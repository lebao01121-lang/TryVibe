import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { TryOnGarmentCategory } from '@atelier/contracts';
import { setStoredSession } from '../lib/api-client';
import {
  BFF_OFFLINE_BADGE,
  BFF_OFFLINE_GUIDANCE,
  JOB_MAX_WAIT_MS,
  LOCAL_WORKER_OFFLINE_BADGE,
  OUTFIT_JOB_MAX_WAIT_MS,
  TryOnSynthesisError,
  classifyTryOnSynthesisError,
  isNetworkUnreachableError,
  mapVietnameseErrorMessage,
  resolveTryOnErrorStatusBadge,
  resolveTryOnJobMaxWaitMs,
  shouldRenderTryOnErrorGuidance,
  synthesizeTryOn,
} from '../features/virtual-tryon/vton/tryOnSynthesisClient';
import type {
  SessionPersonFrame,
  TryOnSynthesisGarmentInput,
  TryOnSynthesisProgress,
} from '../features/virtual-tryon/vton/types';

const FALLBACK_BADGE = {
  isHealthy: true,
  label: 'Thử Ảnh Chuẩn HD · Sẵn sàng',
  guidanceDetail: 'Phòng Thử Đồ AI chuẩn HD đã sẵn sàng.',
};

function createTestPersonFrame(hash = 'portrait-hash-vton-001'): SessionPersonFrame {
  return {
    frameId: `frame-${hash}`,
    frameHash: hash,
    dataUrl: `data:image/jpeg;base64,${'A'.repeat(64)}`,
    width: 768,
    height: 1024,
    source: 'upload',
    label: 'Ảnh chân dung kiểm thử',
    poseLandmarks: [],
    ambientRgb: [220, 210, 200],
    isFullBodyCaptured: true,
    capturedAt: Date.now(),
    expiresAt: Date.now() + 900_000,
  };
}

function createTestGarment(
  id = 'prod-dress-001',
): TryOnSynthesisGarmentInput {
  return {
    productId: id,
    variantId: `${id}-v1`,
    slot: 'onePiece',
    garmentCategory: TryOnGarmentCategory.OVERALL,
    name: 'Đầm Midi Cổ Vuông Chiết Eo',
    garmentImageUrl: '/images/products/dam-midi-co-vuong-chiet-eo.webp',
    colorHex: '#1C1410',
    colorName: 'Nâu Espresso',
  };
}

describe('tryOnSynthesisClient — timeout alignment, error classification, quota badge & live progress', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    setStoredSession(null);
  });

  afterEach(() => {
    setStoredSession(null);
    globalThis.fetch = originalFetch;
  });

  it('aligns single-step JOB_MAX_WAIT_MS to 140s and scales multi-step OUTFIT to 240s', () => {
    assert.equal(JOB_MAX_WAIT_MS, 140_000);
    assert.equal(OUTFIT_JOB_MAX_WAIT_MS, 240_000);
    assert.equal(resolveTryOnJobMaxWaitMs(undefined), 140_000);
    assert.equal(resolveTryOnJobMaxWaitMs(1), 140_000);
    assert.equal(resolveTryOnJobMaxWaitMs(2), 240_000);
    assert.equal(resolveTryOnJobMaxWaitMs(3), 240_000);
  });

  it('maps every distinct backend/client error code to clear Vietnamese copy without lumping into offline', () => {
    for (const timeoutCode of [
      'LOCAL_VTON_TIMEOUT',
      'TRYON_JOB_TIMEOUT',
      'UPSTREAM_TIMEOUT',
      'TRYON_REQUEST_TIMEOUT',
    ]) {
      assert.equal(
        mapVietnameseErrorMessage(504, timeoutCode, undefined),
        'Phiên thử đồ AI mất nhiều thời gian hơn dự kiến.',
      );
      assert.equal(isNetworkUnreachableError(504, timeoutCode, undefined), false);
    }

    for (const busyCode of ['LOCAL_VTON_WORKER_BUSY', 'LOCAL_VTON_CIRCUIT_OPEN']) {
      assert.equal(
        mapVietnameseErrorMessage(503, busyCode, undefined),
        'Phòng thử đồ AI đang xử lý phiên khác, vui lòng thử lại sau vài giây.',
      );
      assert.equal(isNetworkUnreachableError(503, busyCode, undefined), false);
    }

    assert.equal(
      mapVietnameseErrorMessage(500, 'LOCAL_VTON_INFERENCE_FAILED', undefined),
      'GPU gặp sự cố tạm thời khi dựng ảnh thử đồ AI.',
    );
    assert.equal(
      mapVietnameseErrorMessage(503, 'LOCAL_VTON_WEIGHTS_NOT_INSTALLED', undefined),
      'Mô hình AI thử đồ cục bộ chưa được cài đặt đầy đủ trọng số.',
    );
    assert.equal(
      mapVietnameseErrorMessage(503, 'LOCAL_VTON_WORKER_OFFLINE', undefined),
      'Không thể kết nối tới máy chủ xử lý thử đồ AI.',
    );
    assert.equal(
      isNetworkUnreachableError(0, 'DEPENDENCY_UNAVAILABLE', 'Failed to fetch'),
      true,
    );
    assert.equal(
      isNetworkUnreachableError(504, 'INTERNAL_ERROR', 'Yêu cầu thất bại (HTTP 504)'),
      false,
    );
    assert.equal(
      isNetworkUnreachableError(502, 'INTERNAL_ERROR', 'Yêu cầu thất bại (HTTP 502)'),
      true,
    );
  });

  it('respects server quotaRefunded flag and provides distinct non-duplicate badge + guidance for every category', () => {
    const cases: Array<{
      code: string;
      statusCode?: number;
      quotaRefunded: boolean;
      expectedBadge: string;
    }> = [
      {
        code: 'LOCAL_VTON_TIMEOUT',
        statusCode: 504,
        quotaRefunded: true,
        expectedBadge: 'Xử lý quá thời gian',
      },
      {
        code: 'TRYON_REQUEST_TIMEOUT',
        statusCode: 504,
        quotaRefunded: false,
        expectedBadge: 'Xử lý quá thời gian',
      },
      {
        code: 'LOCAL_VTON_WORKER_BUSY',
        statusCode: 503,
        quotaRefunded: true,
        expectedBadge: 'Phòng thử AI đang bận',
      },
      {
        code: 'LOCAL_VTON_CIRCUIT_OPEN',
        statusCode: 503,
        quotaRefunded: false,
        expectedBadge: 'Phòng thử AI đang bận',
      },
      {
        code: 'LOCAL_VTON_INFERENCE_FAILED',
        statusCode: 500,
        quotaRefunded: true,
        expectedBadge: 'Lỗi xử lý GPU AI',
      },
      {
        code: 'LOCAL_VTON_WORKER_OFFLINE',
        statusCode: 503,
        quotaRefunded: true,
        expectedBadge: LOCAL_WORKER_OFFLINE_BADGE,
      },
      {
        code: 'LOCAL_VTON_WORKER_OFFLINE',
        statusCode: 503,
        quotaRefunded: false,
        expectedBadge: LOCAL_WORKER_OFFLINE_BADGE,
      },
      {
        code: 'BFF_UNREACHABLE',
        statusCode: 0,
        quotaRefunded: false,
        expectedBadge: BFF_OFFLINE_BADGE,
      },
    ];

    for (const tc of cases) {
      const err = new TryOnSynthesisError(
        mapVietnameseErrorMessage(tc.statusCode ?? 500, tc.code, undefined),
        tc.code,
        {
          statusCode: tc.statusCode,
          isNetworkUnreachable: tc.code === 'BFF_UNREACHABLE',
          quotaRefunded: tc.quotaRefunded,
        },
      );
      const classified = classifyTryOnSynthesisError(err);
      assert.equal(classified.code, tc.code);
      assert.equal(
        classified.quotaRefunded,
        tc.quotaRefunded,
        `quotaRefunded mismatch for ${tc.code} (${String(tc.quotaRefunded)})`,
      );

      const badge = resolveTryOnErrorStatusBadge(
        classified,
        tc.code === 'BFF_UNREACHABLE' ? 'offline' : 'online',
        FALLBACK_BADGE,
      );
      assert.equal(badge.label, tc.expectedBadge);
      assert.equal(
        shouldRenderTryOnErrorGuidance(classified.message, badge.guidanceDetail),
        true,
        `guidanceDetail must be non-empty and distinct from message for ${tc.code}`,
      );
    }

    // Hard deduplication guard rejects empty or identical messages (case-insensitive)
    assert.equal(shouldRenderTryOnErrorGuidance('abc', ''), false);
    assert.equal(shouldRenderTryOnErrorGuidance('abc', '   '), false);
    assert.equal(
      shouldRenderTryOnErrorGuidance(BFF_OFFLINE_GUIDANCE, BFF_OFFLINE_GUIDANCE),
      false,
    );
    assert.equal(
      shouldRenderTryOnErrorGuidance(
        'Hệ thống đang bận.',
        '  hệ thống đang bận.  ',
      ),
      false,
    );
  });

  it('preserves distinct errorCode + server quotaRefunded on FAILED async job polls', async () => {
    let pollCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bff/v1/tryon/synthesize')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-timeout-001',
              status: 'QUEUED',
              progressPct: 15,
              stageLabel: 'Đã xếp hàng xử lý GPU AI...',
              stepCurrent: 1,
              stepTotal: 1,
            },
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/bff/v1/tryon/jobs/job-timeout-001')) {
        pollCount += 1;
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-timeout-001',
              status: 'FAILED',
              errorCode: 'LOCAL_VTON_TIMEOUT',
              errorMessage: 'Local worker timed out after 120s',
              quotaRefunded: true,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    let caught: unknown = null;
    try {
      await synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-fail-timeout'),
        garments: [createTestGarment('dress-fail-1')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });
    } catch (err) {
      caught = err;
    }

    assert.ok(pollCount >= 1);
    assert.ok(caught instanceof TryOnSynthesisError);
    const classified = classifyTryOnSynthesisError(caught);
    assert.equal(classified.code, 'LOCAL_VTON_TIMEOUT');
    assert.equal(classified.quotaRefunded, true);
    assert.equal(classified.isLocalWorkerOffline, false);
    assert.equal(classified.isNetworkUnreachable, false);
    assert.equal(
      classified.message,
      'Phiên thử đồ AI mất nhiều thời gian hơn dự kiến.',
    );
  });

  it('streams monotonic live step ticks (45% -> 82%) and ignores regressive out-of-order poll ticks', async () => {
    const progressEvents: TryOnSynthesisProgress[] = [];
    const pollResponses = [
      {
        jobId: 'job-progress-001',
        status: 'PROCESSING',
        progressPct: 45,
        stepMessage: 'Đang dệt phom vải AI (bước 1/20)...',
      },
      {
        jobId: 'job-progress-001',
        status: 'PROCESSING',
        progressPct: 68,
        stepMessage: 'Đang dệt phom vải AI (bước 12/20)...',
      },
      // Out-of-order stale tick with lower percentage must not regress pct or label
      {
        jobId: 'job-progress-001',
        status: 'PROCESSING',
        progressPct: 52,
        stepMessage: 'Đang dệt phom vải AI (bước 4/20)...',
      },
      {
        jobId: 'job-progress-001',
        status: 'COMPLETED',
        progressPct: 100,
        providerUsed: 'local_gpu',
        sanitizedMinioPresignedUrl: '/images/tryon/result-hd.webp',
      },
    ];
    let pollIdx = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/bff/v1/tryon/synthesize')) {
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              jobId: 'job-progress-001',
              status: 'QUEUED',
              progressPct: 12,
              stageLabel: 'Đang khởi tạo phiên AI...',
              stepCurrent: 1,
              stepTotal: 1,
            },
          }),
          { status: 202, headers: { 'Content-Type': 'application/json' } },
        );
      }
      if (url.includes('/bff/v1/tryon/jobs/job-progress-001')) {
        const nextPayload =
          pollResponses[Math.min(pollIdx, pollResponses.length - 1)];
        pollIdx += 1;
        return new Response(
          JSON.stringify({ success: true, data: nextPayload }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const result = await synthesizeTryOn({
      personFrame: createTestPersonFrame('hash-live-progress'),
      garments: [createTestGarment('dress-live-1')],
      lightingPreset: 'atelier',
      privacyConsent: true,
      onProgress: (evt) => {
        progressEvents.push(evt);
      },
    });

    assert.equal(result.resultDataUrl, '/images/tryon/result-hd.webp');
    assert.ok(progressEvents.length >= 4);

    // Monotonic check: progressPct NEVER decreases across any consecutive event
    for (let i = 1; i < progressEvents.length; i += 1) {
      assert.ok(
        progressEvents[i]!.progressPct >= progressEvents[i - 1]!.progressPct,
        `Progress jumped backwards: ${progressEvents[i - 1]!.progressPct}% -> ${progressEvents[i]!.progressPct}%`,
      );
    }

    // Stale 52% tick must NOT overwrite the 68% step 12/20 label backwards
    const step12Event = progressEvents.find((e) =>
      e.stageLabel.includes('bước 12/20'),
    );
    assert.ok(step12Event, 'Expected live stepMessage "bước 12/20" to surface');
    const regressedLabel = progressEvents.find((e) =>
      e.stageLabel.includes('bước 4/20'),
    );
    assert.equal(
      regressedLabel,
      undefined,
      'Regressive out-of-order tick must not overwrite newer stageLabel',
    );
  });

  it('preserves sync 503 LOCAL_VTON_WORKER_BUSY and 504 UPSTREAM_TIMEOUT without mislabeling BFF offline', async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'LOCAL_VTON_WORKER_BUSY',
            message: 'Worker busy',
          },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    let busyErr: unknown = null;
    try {
      await synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-sync-busy'),
        garments: [createTestGarment('dress-busy-1')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });
    } catch (err) {
      busyErr = err;
    }

    assert.ok(busyErr instanceof TryOnSynthesisError);
    assert.equal(busyErr.code, 'LOCAL_VTON_WORKER_BUSY');
    assert.equal(busyErr.isNetworkUnreachable, false);
    assert.equal(busyErr.quotaRefunded, false);

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: false,
          error: {
            code: 'UPSTREAM_TIMEOUT',
            message: 'Gateway timeout',
          },
        }),
        { status: 504, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    let timeoutErr: unknown = null;
    try {
      await synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-sync-timeout'),
        garments: [createTestGarment('dress-timeout-1')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });
    } catch (err) {
      timeoutErr = err;
    }

    assert.ok(timeoutErr instanceof TryOnSynthesisError);
    assert.equal(timeoutErr.code, 'UPSTREAM_TIMEOUT');
    assert.equal(timeoutErr.isNetworkUnreachable, false);
    assert.equal(timeoutErr.quotaRefunded, false);
  });

  it('distinguishes local INITIAL_REQUEST_TIMEOUT_MS abort (TRYON_REQUEST_TIMEOUT) from genuine BFF_UNREACHABLE network failure', async (t) => {
    // 1. Local INITIAL_REQUEST_TIMEOUT_MS firing -> TRYON_REQUEST_TIMEOUT (NOT BFF_UNREACHABLE!)
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyFetchStarted = resolve;
      });

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        notifyFetchStarted();
        return await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const abortErr = new Error('This operation was aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
        });
      }) as typeof fetch;

      const synthPromise = synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-init-timeout'),
        garments: [createTestGarment('dress-init-timeout')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });

      // Wait until computeTryOnCacheKey completes and fetch() is actually invoked with linked.signal
      await fetchStarted;
      t.mock.timers.tick(28_500);

      let timeoutAbortErr: unknown = null;
      try {
        await synthPromise;
      } catch (err) {
        timeoutAbortErr = err;
      }

      assert.ok(timeoutAbortErr instanceof TryOnSynthesisError);
      assert.equal(timeoutAbortErr.code, 'TRYON_REQUEST_TIMEOUT');
      assert.equal(timeoutAbortErr.statusCode, 504);
      assert.equal(timeoutAbortErr.isNetworkUnreachable, false);
      assert.equal(timeoutAbortErr.quotaRefunded, false);
    } finally {
      t.mock.timers.reset();
    }

    // 2. Genuine network failure (status 0 without local timeout) -> BFF_UNREACHABLE
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;

    let netErr: unknown = null;
    try {
      await synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-net-fail'),
        garments: [createTestGarment('dress-net-fail')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });
    } catch (err) {
      netErr = err;
    }

    assert.ok(netErr instanceof TryOnSynthesisError);
    assert.equal(netErr.code, 'BFF_UNREACHABLE');
    assert.equal(netErr.isNetworkUnreachable, true);
    assert.equal(netErr.quotaRefunded, false);
  });
});
