import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OLLAMA_QUEUE_MAX_SIZE,
  OLLAMA_CONSTRAINED_RAM_GIB,
  OllamaModelClient,
  OllamaPriorityQueue,
  OllamaQueueOverloadedError,
  OllamaRequestPriority,
  getSharedOllamaPriorityQueue,
  resetSharedOllamaPriorityQueue,
  resolveDefaultOllamaMaxConcurrency,
} from '../index';

const BASE_URL = 'http://127.0.0.1:11434';
const MODEL = 'qwen3.5:4b';
const GIB = 1024 * 1024 * 1024;

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function chatJsonResponse(content: string): Response {
  return jsonResponse({
    model: MODEL,
    message: { role: 'assistant', content },
    done: true,
    prompt_eval_count: 10,
    eval_count: 6,
    eval_duration: 100_000_000,
    total_duration: 150_000_000,
  });
}

describe('Layer 1 — OllamaPriorityQueue & OllamaModelClient integration', () => {
  const fetchMock = vi.fn();
  const savedEnv = { ...process.env };

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    delete process.env.OLLAMA_MAX_CONCURRENT_REQUESTS;
    resetSharedOllamaPriorityQueue();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetSharedOllamaPriorityQueue();
    process.env = { ...savedEnv };
  });

  describe('defaults and configuration', () => {
    it('resolves maxConcurrency=1 for <=16.5 GiB RAM, 2 for >16.5 GiB, and honours env override', () => {
      expect(OLLAMA_CONSTRAINED_RAM_GIB).toBe(16.5);
      expect(DEFAULT_OLLAMA_QUEUE_MAX_SIZE).toBe(32);

      expect(resolveDefaultOllamaMaxConcurrency(8 * GIB, undefined)).toBe(1);
      expect(resolveDefaultOllamaMaxConcurrency(16 * GIB, undefined)).toBe(1);
      expect(resolveDefaultOllamaMaxConcurrency(16.5 * GIB, undefined)).toBe(1);
      expect(resolveDefaultOllamaMaxConcurrency(17 * GIB, undefined)).toBe(2);
      expect(resolveDefaultOllamaMaxConcurrency(32 * GIB, undefined)).toBe(2);

      expect(resolveDefaultOllamaMaxConcurrency(16 * GIB, '3')).toBe(3);
      expect(resolveDefaultOllamaMaxConcurrency(32 * GIB, '1')).toBe(1);
      // Invalid env values fall back to RAM heuristic
      expect(resolveDefaultOllamaMaxConcurrency(16 * GIB, '0')).toBe(1);
      expect(resolveDefaultOllamaMaxConcurrency(32 * GIB, 'abc')).toBe(2);
    });

    it('applies explicit options over environment variables', () => {
      process.env.OLLAMA_MAX_CONCURRENT_REQUESTS = '4';
      const fromEnv = new OllamaPriorityQueue();
      expect(fromEnv.getMaxConcurrency()).toBe(4);
      expect(fromEnv.getMaxQueueSize()).toBe(32);

      const explicit = new OllamaPriorityQueue({
        maxConcurrency: 2,
        maxQueueSize: 10,
      });
      expect(explicit.getMaxConcurrency()).toBe(2);
      expect(explicit.getMaxQueueSize()).toBe(10);
    });
  });

  describe('strict priority ordering P0 > P1 > P2 > P3', () => {
    it('executes queued tasks in strict P0 > P1 > P2 > P3 order (FIFO within same priority) under concurrency=1', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      const gate = createDeferred<void>();
      const executionOrder: string[] = [];

      // Occupy the single slot
      const first = queue.enqueue(
        async () => {
          executionOrder.push('INITIAL');
          await gate.promise;
          return 'init';
        },
        { priority: OllamaRequestPriority.P0_REALTIME_CHAT },
      );

      // Enqueue mixed priorities while busy
      const p3a = queue.enqueue(
        async () => {
          executionOrder.push('P3-a');
          return 'P3-a';
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );
      const p2a = queue.enqueue(
        async () => {
          executionOrder.push('P2-a');
          return 'P2-a';
        },
        { priority: OllamaRequestPriority.P2_VISION_AND_BI },
      );
      const p1a = queue.enqueue(
        async () => {
          executionOrder.push('P1-a');
          return 'P1-a';
        },
        { priority: OllamaRequestPriority.P1_AGENT_WHISPER },
      );
      const p0a = queue.enqueue(
        async () => {
          executionOrder.push('P0-a');
          return 'P0-a';
        },
        { priority: OllamaRequestPriority.P0_REALTIME_CHAT },
      );
      const p2b = queue.enqueue(
        async () => {
          executionOrder.push('P2-b');
          return 'P2-b';
        },
        { priority: OllamaRequestPriority.P2_VISION_AND_BI },
      );
      const p0b = queue.enqueue(
        async () => {
          executionOrder.push('P0-b');
          return 'P0-b';
        },
        { priority: OllamaRequestPriority.P0_REALTIME_CHAT },
      );
      const p1b = queue.enqueue(
        async () => {
          executionOrder.push('P1-b');
          return 'P1-b';
        },
        { priority: OllamaRequestPriority.P1_AGENT_WHISPER },
      );
      const p3b = queue.enqueue(
        async () => {
          executionOrder.push('P3-b');
          return 'P3-b';
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );

      const midStats = queue.getStats();
      expect(midStats.active).toBe(1);
      expect(midStats.queuedTotal).toBe(8);
      expect(midStats.queuedByPriority).toEqual({
        [OllamaRequestPriority.P0_REALTIME_CHAT]: 2,
        [OllamaRequestPriority.P1_AGENT_WHISPER]: 2,
        [OllamaRequestPriority.P2_VISION_AND_BI]: 2,
        [OllamaRequestPriority.P3_SHADOW_LEARNING]: 2,
      });

      gate.resolve();
      const results = await Promise.all([
        first,
        p3a,
        p2a,
        p1a,
        p0a,
        p2b,
        p0b,
        p1b,
        p3b,
      ]);

      expect(results[0]).toBe('init');
      expect(executionOrder).toEqual([
        'INITIAL',
        'P0-a',
        'P0-b',
        'P1-a',
        'P1-b',
        'P2-a',
        'P2-b',
        'P3-a',
        'P3-b',
      ]);

      await queue.drain();
      const endStats = queue.getStats();
      expect(endStats.active).toBe(0);
      expect(endStats.queuedTotal).toBe(0);
      expect(endStats.completed).toBe(9);
      expect(endStats.rejected).toBe(0);
      expect(endStats.avgWaitMs).toBeGreaterThanOrEqual(0);
    });
  });

  describe('P3_SHADOW_LEARNING strict idle-only gate & cooperative yielding', () => {
    it('never runs P3 concurrently with P0..P2 even when maxConcurrency > 1, and lets P0..P2 jump ahead immediately', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 2 });
      const p0Gate = createDeferred<void>();
      const p1Gate = createDeferred<void>();
      const p3Gate = createDeferred<void>();
      const events: string[] = [];

      // 1. Start P0 (active=1 out of 2)
      const p0Task = queue.enqueue(
        async () => {
          events.push('P0:start');
          await p0Gate.promise;
          events.push('P0:end');
        },
        { priority: OllamaRequestPriority.P0_REALTIME_CHAT },
      );
      expect(events).toEqual(['P0:start']);
      expect(queue.getStats().active).toBe(1);

      // 2. Enqueue P3 while P0 is active -> MUST stay queued despite spare concurrency slot
      const p3Task = queue.enqueue(
        async () => {
          events.push('P3:start');
          await p3Gate.promise;
          events.push('P3:end');
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );
      await Promise.resolve();
      expect(events).toEqual(['P0:start']);
      expect(queue.getStats().active).toBe(1);
      expect(queue.getStats().queuedByPriority[OllamaRequestPriority.P3_SHADOW_LEARNING]).toBe(1);

      // 3. Enqueue P1 while P0 is active and P3 is queued -> P1 jumps ahead immediately on slot 2
      const p1Task = queue.enqueue(
        async () => {
          events.push('P1:start');
          await p1Gate.promise;
          events.push('P1:end');
        },
        { priority: OllamaRequestPriority.P1_AGENT_WHISPER },
      );
      expect(events).toEqual(['P0:start', 'P1:start']);
      expect(queue.getStats().active).toBe(2);
      expect(queue.getStats().queuedByPriority[OllamaRequestPriority.P3_SHADOW_LEARNING]).toBe(1);

      // 4. Finish P0 -> P1 is still active (active=1), so P3 MUST still wait
      p0Gate.resolve();
      await p0Task;
      await Promise.resolve();
      expect(events).toEqual(['P0:start', 'P1:start', 'P0:end']);
      expect(queue.getStats().active).toBe(1);
      expect(queue.getStats().queuedByPriority[OllamaRequestPriority.P3_SHADOW_LEARNING]).toBe(1);

      // 5. Finish P1 -> active reaches 0 and no P0..P2 waiting -> P3 finally starts
      p1Gate.resolve();
      await p1Task;
      await Promise.resolve();
      expect(events).toEqual(['P0:start', 'P1:start', 'P0:end', 'P1:end', 'P3:start']);
      expect(queue.getStats().active).toBe(1);
      expect(queue.getStats().queuedTotal).toBe(0);

      p3Gate.resolve();
      await p3Task;
      expect(events).toEqual(['P0:start', 'P1:start', 'P0:end', 'P1:end', 'P3:start', 'P3:end']);
      expect(queue.getStats().active).toBe(0);
    });

    it('runs P3 tasks strictly one at a time even when maxConcurrency > 1', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 3 });
      const firstGate = createDeferred<void>();
      let concurrentP3 = 0;
      let maxConcurrentP3 = 0;

      const t1 = queue.enqueue(
        async () => {
          concurrentP3 += 1;
          maxConcurrentP3 = Math.max(maxConcurrentP3, concurrentP3);
          await firstGate.promise;
          concurrentP3 -= 1;
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );

      const t2 = queue.enqueue(
        async () => {
          concurrentP3 += 1;
          maxConcurrentP3 = Math.max(maxConcurrentP3, concurrentP3);
          concurrentP3 -= 1;
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );

      await Promise.resolve();
      expect(queue.getStats().active).toBe(1);
      expect(queue.getStats().queuedByPriority[OllamaRequestPriority.P3_SHADOW_LEARNING]).toBe(1);

      firstGate.resolve();
      await Promise.all([t1, t2]);
      expect(maxConcurrentP3).toBe(1);
    });

    it('exposes hasHigherPriorityPending(priority) so long P3 background jobs can cooperatively yield', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      const step1Gate = createDeferred<void>();
      let yieldedEarly = false;

      const p3Job = queue.enqueue(
        async () => {
          expect(
            queue.hasHigherPriorityPending(OllamaRequestPriority.P3_SHADOW_LEARNING),
          ).toBe(false);
          await step1Gate.promise;
          if (
            queue.hasHigherPriorityPending(OllamaRequestPriority.P3_SHADOW_LEARNING)
          ) {
            yieldedEarly = true;
            return 'yielded';
          }
          return 'finished-all';
        },
        { priority: OllamaRequestPriority.P3_SHADOW_LEARNING },
      );

      // A realtime customer chat request arrives while P3 is running
      const p0Job = queue.enqueue(async () => 'chat-reply', {
        priority: OllamaRequestPriority.P0_REALTIME_CHAT,
      });

      expect(
        queue.hasHigherPriorityPending(OllamaRequestPriority.P3_SHADOW_LEARNING),
      ).toBe(true);
      expect(
        queue.hasHigherPriorityPending(OllamaRequestPriority.P1_AGENT_WHISPER),
      ).toBe(true);
      expect(
        queue.hasHigherPriorityPending(OllamaRequestPriority.P0_REALTIME_CHAT),
      ).toBe(false);

      step1Gate.resolve();
      const [p3Res, p0Res] = await Promise.all([p3Job, p0Job]);
      expect(yieldedEarly).toBe(true);
      expect(p3Res).toBe('yielded');
      expect(p0Res).toBe('chat-reply');
      expect(
        queue.hasHigherPriorityPending(OllamaRequestPriority.P3_SHADOW_LEARNING),
      ).toBe(false);
    });
  });

  describe('queue overflow, maxWaitMs, AbortSignal, clear(), and drain()', () => {
    it('rejects excess requests with OllamaQueueOverloadedError (code=OLLAMA_QUEUE_OVERLOADED)', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1, maxQueueSize: 2 });
      const gate = createDeferred<void>();

      const activeTask = queue.enqueue(() => gate.promise);
      const q1 = queue.enqueue(async () => 'q1');
      const q2 = queue.enqueue(async () => 'q2');

      let caught: unknown;
      try {
        await queue.enqueue(async () => 'overflow', {
          priority: OllamaRequestPriority.P2_VISION_AND_BI,
        });
      } catch (err) {
        caught = err;
      }

      expect(caught).toBeInstanceOf(OllamaQueueOverloadedError);
      const overloadErr = caught as OllamaQueueOverloadedError;
      expect(overloadErr.code).toBe('OLLAMA_QUEUE_OVERLOADED');
      expect(overloadErr.reason).toBe('QUEUE_FULL');
      expect(overloadErr.priority).toBe(OllamaRequestPriority.P2_VISION_AND_BI);
      expect(overloadErr.maxQueueSize).toBe(2);
      expect(queue.getStats().rejected).toBe(1);

      gate.resolve();
      await expect(Promise.all([activeTask, q1, q2])).resolves.toEqual([
        undefined,
        'q1',
        'q2',
      ]);
      expect(queue.getStats().completed).toBe(3);
    });

    it('rejects queued tasks exceeding per-task maxWaitMs with OllamaQueueOverloadedError', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      const gate = createDeferred<void>();

      const activeTask = queue.enqueue(() => gate.promise);
      const timedOutTask = queue.enqueue(async () => 'never-runs', {
        priority: OllamaRequestPriority.P2_VISION_AND_BI,
        maxWaitMs: 25,
      });

      await expect(timedOutTask).rejects.toMatchObject({
        name: 'OllamaQueueOverloadedError',
        code: 'OLLAMA_QUEUE_OVERLOADED',
        reason: 'WAIT_TIMEOUT',
      });
      expect(queue.getStats().rejected).toBe(1);
      expect(queue.getStats().queuedTotal).toBe(0);

      gate.resolve();
      await activeTask;
    });

    it('cancels pre-aborted and queued tasks via AbortSignal without invoking task callbacks', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      const gate = createDeferred<void>();
      const neverCalled = vi.fn(async () => 'nope');

      // 1. Pre-aborted signal
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(
        queue.enqueue(neverCalled, { signal: preAborted.signal }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(neverCalled).not.toHaveBeenCalled();

      // 2. Aborted while queued
      const activeTask = queue.enqueue(() => gate.promise);
      const queuedController = new AbortController();
      const queuedTask = queue.enqueue(neverCalled, {
        priority: OllamaRequestPriority.P1_AGENT_WHISPER,
        signal: queuedController.signal,
      });
      const survivingTask = queue.enqueue(async () => 'survived', {
        priority: OllamaRequestPriority.P2_VISION_AND_BI,
      });

      expect(queue.getStats().queuedTotal).toBe(2);
      queuedController.abort();

      await expect(queuedTask).rejects.toMatchObject({ name: 'AbortError' });
      expect(neverCalled).not.toHaveBeenCalled();
      expect(queue.getStats().queuedTotal).toBe(1);
      expect(queue.getStats().rejected).toBe(2);

      gate.resolve();
      await expect(survivingTask).resolves.toBe('survived');
      await activeTask;
    });

    it('supports clear() and drain(), and releases slots when a task throws', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      await expect(queue.drain()).resolves.toBeUndefined();

      const gate = createDeferred<void>();
      const failingActive = queue.enqueue(async () => {
        await gate.promise;
        throw new Error('upstream boom');
      });
      const queued1 = queue.enqueue(async () => 'q1', {
        priority: OllamaRequestPriority.P1_AGENT_WHISPER,
      });
      const queued2 = queue.enqueue(async () => 'q2', {
        priority: OllamaRequestPriority.P3_SHADOW_LEARNING,
      });

      const drainPromise = queue.drain();
      const clearedCount = queue.clear('shutdown');
      expect(clearedCount).toBe(2);

      await expect(queued1).rejects.toMatchObject({
        code: 'OLLAMA_QUEUE_OVERLOADED',
        reason: 'CLEARED',
      });
      await expect(queued2).rejects.toMatchObject({
        code: 'OLLAMA_QUEUE_OVERLOADED',
        reason: 'CLEARED',
      });

      gate.resolve();
      await expect(failingActive).rejects.toThrow('upstream boom');
      await drainPromise;

      expect(queue.getStats()).toMatchObject({
        active: 0,
        queuedTotal: 0,
        completed: 1,
        rejected: 2,
      });

      // Slot is fully usable after error
      await expect(queue.enqueue(async () => 'recovered')).resolves.toBe('recovered');
    });
  });

  describe('OllamaModelClient integration & telemetry', () => {
    it('routes chat() calls through priorityQueue in strict priority order and records stats', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1 });
      const firstChatGate = createDeferred<void>();
      const servedOrder: string[] = [];

      fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).endsWith('/api/tags')) {
          return jsonResponse({ models: [{ name: MODEL }] });
        }
        const body = JSON.parse(String(init?.body)) as {
          messages: Array<{ content: string }>;
        };
        const label = body.messages[0]?.content ?? '';
        servedOrder.push(label);
        if (label === 'initial') {
          await firstChatGate.promise;
        }
        return chatJsonResponse(`reply:${label}`);
      });

      const client = new OllamaModelClient({
        baseUrl: BASE_URL,
        mainModel: MODEL,
        priorityQueue: queue,
      });
      // Warm model cache once so all 4 requests exercise /api/chat directly
      await client.listModels();

      const rInit = client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'initial' }],
      });
      const rP3 = client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'shadow' }],
        priority: OllamaRequestPriority.P3_SHADOW_LEARNING,
      });
      const rP2 = client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'vision-bi' }],
        priority: OllamaRequestPriority.P2_VISION_AND_BI,
      });
      const rP0 = client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'realtime-chat' }],
        // Default priority should be P0_REALTIME_CHAT
      });

      expect(client.getPriorityQueueStats()).toMatchObject({
        maxConcurrency: 1,
        active: 1,
        queuedTotal: 3,
        queuedByPriority: {
          [OllamaRequestPriority.P0_REALTIME_CHAT]: 1,
          [OllamaRequestPriority.P1_AGENT_WHISPER]: 0,
          [OllamaRequestPriority.P2_VISION_AND_BI]: 1,
          [OllamaRequestPriority.P3_SHADOW_LEARNING]: 1,
        },
      });

      firstChatGate.resolve();
      const [resInit, resP3, resP2, resP0] = await Promise.all([
        rInit,
        rP3,
        rP2,
        rP0,
      ]);

      expect(servedOrder).toEqual([
        'initial',
        'realtime-chat',
        'vision-bi',
        'shadow',
      ]);
      expect(resInit.content).toBe('reply:initial');
      expect(resP0.content).toBe('reply:realtime-chat');
      expect(resP2.content).toBe('reply:vision-bi');
      expect(resP3.content).toBe('reply:shadow');

      expect(client.getPriorityQueueStats()).toMatchObject({
        active: 0,
        queuedTotal: 0,
        completed: 4,
        rejected: 0,
      });
    });

    it('preserves 0-cost fallback on queue overload when allowFallback=true without tripping CircuitBreaker, and throws when allowFallback=false', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1, maxQueueSize: 0 });
      const gate = createDeferred<void>();

      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).endsWith('/api/tags')) {
          return jsonResponse({ models: [{ name: MODEL }] });
        }
        await gate.promise;
        return chatJsonResponse('ok');
      });

      const client = new OllamaModelClient({
        baseUrl: BASE_URL,
        mainModel: MODEL,
        priorityQueue: queue,
      });
      await client.listModels();

      const inFlight = client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'first' }],
      });

      // Queue has maxQueueSize=0 -> immediately overloaded
      const fallbackRes = await client.chat({
        model: MODEL,
        messages: [{ role: 'user', content: 'second-fallback' }],
        allowFallback: true,
        fallbackText: 'FALLBACK_OVERLOAD',
      });

      expect(fallbackRes.usedFallback).toBe(true);
      expect(fallbackRes.aiProvider).toBe('rule_fallback');
      expect(fallbackRes.fallbackReason).toBe('OLLAMA_QUEUE_OVERLOADED');
      expect(fallbackRes.content).toBe('FALLBACK_OVERLOAD');
      expect(fallbackRes.costUsd).toBe(0);
      // Overload admission rejection must NOT trip the circuit breaker
      expect(client.getCircuitBreaker().getSnapshot().totalFailures).toBe(0);
      expect(client.getCircuitBreaker().getState()).toBe('CLOSED');

      await expect(
        client.chat({
          model: MODEL,
          messages: [{ role: 'user', content: 'third-strict' }],
          allowFallback: false,
        }),
      ).rejects.toMatchObject({
        name: 'OllamaQueueOverloadedError',
        code: 'OLLAMA_QUEUE_OVERLOADED',
      });

      gate.resolve();
      await inFlight;

      expect(client.getPriorityQueueStats()).toMatchObject({
        active: 0,
        completed: 1,
        rejected: 2,
      });
    });

    it('holds priority queue lease across chatStream() lifecycle and falls back cleanly on stream overload', async () => {
      const queue = new OllamaPriorityQueue({ maxConcurrency: 1, maxQueueSize: 0 });
      const secondChunkGate = createDeferred<void>();
      const encoder = new TextEncoder();

      fetchMock.mockImplementation(async (url: string) => {
        if (String(url).endsWith('/api/tags')) {
          return jsonResponse({ models: [{ name: MODEL }] });
        }
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({ model: MODEL, message: { content: 'Xin ' }, done: false })}\n`,
              ),
            );
            await secondChunkGate.promise;
            controller.enqueue(
              encoder.encode(
                `${JSON.stringify({ model: MODEL, message: { content: 'chào' }, done: true, eval_count: 2 })}\n`,
              ),
            );
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      });

      const client = new OllamaModelClient({
        baseUrl: BASE_URL,
        mainModel: MODEL,
        priorityQueue: queue,
      });
      await client.listModels();

      const streamGen = client.chatStream({
        model: MODEL,
        messages: [{ role: 'user', content: 'stream-1' }],
        priority: OllamaRequestPriority.P0_REALTIME_CHAT,
      });

      // Read first chunk: slot must remain active while stream is open
      const firstChunk = await streamGen.next();
      expect(firstChunk.done).toBe(false);
      expect(firstChunk.value?.delta).toBe('Xin ');
      expect(queue.getStats().active).toBe(1);

      // Concurrent stream with maxQueueSize=0 yields deterministic 0-cost fallback
      const fallbackChunks: string[] = [];
      for await (const chunk of client.chatStream({
        model: MODEL,
        messages: [{ role: 'user', content: 'stream-overloaded' }],
        allowFallback: true,
        fallbackText: 'STREAM_QUEUE_FALLBACK',
      })) {
        fallbackChunks.push(chunk.delta);
        expect(chunk.costUsd).toBe(0);
      }
      expect(fallbackChunks.join('')).toBe('STREAM_QUEUE_FALLBACK');
      expect(queue.getStats().rejected).toBe(1);

      // Strict allowFallback=false throws OllamaQueueOverloadedError
      const strictGen = client.chatStream({
        model: MODEL,
        messages: [{ role: 'user', content: 'stream-strict' }],
        allowFallback: false,
      });
      await expect(strictGen.next()).rejects.toMatchObject({
        code: 'OLLAMA_QUEUE_OVERLOADED',
      });

      // Finish original stream -> slot is released cleanly
      secondChunkGate.resolve();
      const secondChunk = await streamGen.next();
      expect(secondChunk.value?.delta).toBe('chào');
      const endChunk = await streamGen.next();
      expect(endChunk.done).toBe(true);

      expect(queue.getStats()).toMatchObject({
        active: 0,
        completed: 1,
        rejected: 2,
      });
    });

    it('allows disabling the priority queue via enablePriorityQueue=false and supports shared queue coordination', async () => {
      const disabledClient = new OllamaModelClient({
        baseUrl: BASE_URL,
        enablePriorityQueue: false,
      });
      expect(disabledClient.getPriorityQueue()).toBeNull();
      expect(disabledClient.getPriorityQueueStats()).toBeNull();

      const shared = getSharedOllamaPriorityQueue();
      const c1 = new OllamaModelClient({ baseUrl: BASE_URL, priorityQueue: shared });
      const c2 = new OllamaModelClient({ baseUrl: BASE_URL, priorityQueue: shared });
      expect(c1.getPriorityQueue()).toBe(shared);
      expect(c2.getPriorityQueue()).toBe(shared);
    });
  });
});
