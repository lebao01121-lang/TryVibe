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
  synthesizeLiveMirrorFrame,
  synthesizeTryOn,
} from '../features/virtual-tryon/vton/tryOnSynthesisClient';
import { computeTryOnCacheKey } from '../features/virtual-tryon/vton/sessionPersonStore';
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

  it('aligns single-step JOB_MAX_WAIT_MS to 165s (>= 150s CatVTON MPS) and scales multi-step OUTFIT to 240s', () => {
    assert.equal(JOB_MAX_WAIT_MS, 165_000);
    assert.ok(JOB_MAX_WAIT_MS >= 150_000);
    assert.equal(OUTFIT_JOB_MAX_WAIT_MS, 240_000);
    assert.equal(resolveTryOnJobMaxWaitMs(undefined), 165_000);
    assert.equal(resolveTryOnJobMaxWaitMs(1), 165_000);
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

  it('forwards optional qualityMode and separates fast vs HD client cache keys (legacy key unchanged)', async () => {
    const garments = [createTestGarment('dress-quality-1')];
    const legacyKey = await computeTryOnCacheKey('hash-quality', garments, 'atelier');
    const hdKey = await computeTryOnCacheKey('hash-quality', garments, 'atelier', 'hd');
    const fastKey = await computeTryOnCacheKey('hash-quality', garments, 'atelier', 'fast');
    assert.equal(hdKey, legacyKey);
    assert.notEqual(fastKey, legacyKey);

    const sentBodies: Array<Record<string, unknown>> = [];
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentBodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return new Response(
        JSON.stringify({
          success: false,
          error: { code: 'LOCAL_VTON_WORKER_BUSY', message: 'Worker busy' },
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } },
      );
    }) as typeof fetch;

    for (const qualityMode of ['fast', undefined] as const) {
      sentBodies.length = 0;
      await assert.rejects(
        synthesizeTryOn({
          personFrame: createTestPersonFrame(`hash-quality-${qualityMode ?? 'legacy'}`),
          garments,
          lightingPreset: 'atelier',
          privacyConsent: true,
          ...(qualityMode ? { qualityMode } : {}),
        }),
        TryOnSynthesisError,
      );
      assert.ok(sentBodies.length >= 1);
      for (const body of sentBodies) {
        if (qualityMode) {
          assert.equal(body.qualityMode, 'fast');
        } else {
          assert.equal('qualityMode' in body, false);
        }
      }
    }
  });

  it('passes 28s timeoutMs to apiFetch (never prematurely aborting at 8s) and rewrites local MinIO URLs for Safari', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let notifyFetchStarted!: () => void;
      const fetchStarted = new Promise<void>((resolve) => {
        notifyFetchStarted = resolve;
      });
      let sawAbortBefore12s = false;

      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        notifyFetchStarted();
        return await new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            sawAbortBefore12s = true;
            const abortErr = new Error('The operation was aborted.');
            abortErr.name = 'AbortError';
            reject(abortErr);
          });
          setTimeout(() => {
            resolve(
              new Response(
                JSON.stringify({
                  success: true,
                  data: {
                    jobId: 'job-macos-12s',
                    status: 'COMPLETED',
                    cacheHit: false,
                    providerUsed: 'PHOTOMETRIC_INPAINT',
                    sanitizedMinioPresignedUrl:
                      'http://127.0.0.1:9000/atelier-private-tryon/results/job-macos-12s.webp?X-Amz-Signature=abc',
                  },
                }),
                { status: 200, headers: { 'Content-Type': 'application/json' } },
              ),
            );
          }, 12_000);
        });
      }) as typeof fetch;

      const synthPromise = synthesizeTryOn({
        personFrame: createTestPersonFrame('hash-macos-12s'),
        garments: [createTestGarment('shirt-bao-loc-12s')],
        lightingPreset: 'atelier',
        privacyConsent: true,
      });

      await fetchStarted;
      t.mock.timers.tick(12_500);
      const res = await synthPromise;

      assert.equal(sawAbortBefore12s, false, 'Must NOT abort at apiFetch default 8s timeout');
      assert.equal(
        res.resultDataUrl,
        '/storage/atelier-private-tryon/results/job-macos-12s.webp?X-Amz-Signature=abc',
      );
    } finally {
      t.mock.timers.reset();
    }
  });

  it('loads the encrypted result as the signed-in owner and keeps it in memory, retrying a failed download', async () => {
    const originalFileReader = globalThis.FileReader;
    globalThis.FileReader = class {
      result: string | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsDataURL(blob: Blob) {
        void blob.arrayBuffer().then((buf) => {
          this.result = `data:${blob.type};base64,${Buffer.from(buf).toString('base64')}`;
          this.onload?.();
        });
      }
    } as unknown as typeof FileReader;
    try {
      setStoredSession({ accessToken: 'jwt-owner' } as Parameters<typeof setStoredSession>[0]);
      const picture = 'data:image/webp;base64,UklGRg==';

      for (const instant of [true, false]) {
        const jobId = `job-owner-${instant}`;
        const done = {
          jobId,
          status: 'COMPLETED',
          providerUsed: 'local_gpu',
          sanitizedMinioPresignedUrl: `/bff/v1/tryon/jobs/${jobId}/image`,
        };
        const imageTokens: Array<string | null> = [];
        globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          if (url.endsWith('/image')) {
            imageTokens.push(new Headers(init?.headers).get('authorization'));
            // Waiting jobs poll again, so one lost download must not lose the result
            return !instant && imageTokens.length === 1
              ? new Response('', { status: 502 })
              : new Response(Buffer.from('RIFF'), {
                  status: 200,
                  headers: { 'Content-Type': 'image/webp' },
                });
          }
          const data = instant || url.includes('/jobs/') ? done : { jobId, status: 'QUEUED' };
          return new Response(JSON.stringify({ success: true, data }), {
            status: data.status === 'QUEUED' ? 202 : 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }) as typeof fetch;

        const result = await synthesizeTryOn({
          personFrame: createTestPersonFrame(`hash-owner-${instant}`),
          garments: [createTestGarment(`dress-owner-${instant}`)],
          lightingPreset: 'atelier',
          privacyConsent: true,
        });
        assert.equal(result.resultDataUrl, picture);
        assert.deepEqual(
          imageTokens,
          instant ? ['Bearer jwt-owner'] : ['Bearer jwt-owner', 'Bearer jwt-owner'],
        );
      }
    } finally {
      globalThis.FileReader = originalFileReader;
    }
  });

  it('maps 401 AUTH_REQUIRED_FOR_SERVICE clearly and executes synthesizeLiveMirrorFrame with consent enforcement', async () => {
    assert.equal(
      mapVietnameseErrorMessage(401, 'AUTH_REQUIRED_FOR_SERVICE', undefined),
      'Vui lòng đăng nhập thành viên TryVibe để sử dụng Phòng Thử Đồ AI.',
    );
    assert.equal(isNetworkUnreachableError(401, 'AUTH_REQUIRED_FOR_SERVICE', undefined), false);

    const authErr = new TryOnSynthesisError(
      mapVietnameseErrorMessage(401, 'AUTH_REQUIRED_FOR_SERVICE', undefined),
      'AUTH_REQUIRED_FOR_SERVICE',
      { statusCode: 401, isNetworkUnreachable: false, quotaRefunded: false },
    );
    const badge = resolveTryOnErrorStatusBadge(
      classifyTryOnSynthesisError(authErr),
      'online',
      FALLBACK_BADGE,
    );
    assert.equal(badge.label, 'Cần đăng nhập thành viên');

    await assert.rejects(
      synthesizeLiveMirrorFrame({
        personImageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
        garments: [createTestGarment('live-consent-check')],
        privacyConsent: false,
      }),
      (err: unknown) =>
        err instanceof TryOnSynthesisError && err.code === 'PRIVACY_CONSENT_REQUIRED',
    );

    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          success: true,
          data: {
            ok: true,
            frameDataUrl: 'data:image/webp;base64,UklGRh4AAABXRUJQ',
            width: 576,
            height: 768,
            latencyMs: 310,
            engine: 'SELF_HOSTED_ONNX_CPU_LIVE',
            zeroPiiRamOnly: true,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    const liveRes = await synthesizeLiveMirrorFrame({
      personImageDataUrl: 'data:image/jpeg;base64,' + 'A'.repeat(64),
      garments: [createTestGarment('live-ok')],
      privacyConsent: true,
    });
    assert.equal(liveRes.ok, true);
    assert.equal(liveRes.frameDataUrl, 'data:image/webp;base64,UklGRh4AAABXRUJQ');
    assert.equal(liveRes.engine, 'SELF_HOSTED_ONNX_CPU_LIVE');
    assert.equal(liveRes.zeroPiiRamOnly, true);
  });

  it('classifies khaki/denim shirts as upper and khaki/denim/suit jackets as outerwear (never lower)', async () => {
    const { inferGarmentSlot, resolveGarmentCategoryForSpec, buildActiveGarmentSpec } =
      await import('../features/virtual-tryon/vton/virtual-tryon-modal-helpers');

    const makeProduct = (
      slug: string,
      name: string,
      categorySlug: string,
      tryonGarmentCategory: TryOnGarmentCategory,
    ) =>
      ({
        id: `id-${slug}`,
        categoryId: 'cat-1',
        categorySlug,
        categoryName: categorySlug,
        slug,
        name,
        brandName: 'TryVibe Fashion Store',
        description: name,
        fabricComposition: 'Cotton',
        fitType: 'F4_LOOSE',
        stretchLevel: 'LIGHT',
        fabricWeight: '220gsm',
        gender: 'MEN',
        isTryonEnabled: true,
        tryonGarmentCategory,
        tryonFlatAssetUrl: `/seed/${slug}.webp`,
        minPriceVnd: 339000,
        stockStatusSummary: 'IN_STOCK',
        status: 'PUBLISHED',
        sizeChartId: null,
        sizeChart: null,
        occasionSlugs: [],
        seasonSlugs: [],
        variants: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }) as unknown as Parameters<typeof inferGarmentSlot>[0];

    const khakiShirt = makeProduct(
      'ao-so-mi-tay-ngan-easycare-seventy-seven',
      'Áo Sơ Mi Tay Ngắn DurableTex™ Vải Kaki Rã Thân Cách Điệu Túi Nắp Phom Rộng F4 - The Weekend 103 Xám Đậm',
      'ao-so-mi-tay-ngan',
      TryOnGarmentCategory.UPPER,
    );
    assert.equal(inferGarmentSlot(khakiShirt), 'upper');
    const khakiSpec = buildActiveGarmentSpec('upper', khakiShirt, 0, 'M');
    assert.equal(resolveGarmentCategoryForSpec(khakiSpec), TryOnGarmentCategory.UPPER);

    assert.equal(
      inferGarmentSlot(
        makeProduct(
          'ao-khoac-jean-trucker-denim-no-style',
          'Áo Khoác Raw Jean DurableTex™ Đứng Phom Bền Bỉ Phom Vừa F3',
          'ao-khoac-jean',
          TryOnGarmentCategory.UPPER,
        ),
      ),
      'outerwear',
    );
    assert.equal(
      inferGarmentSlot(
        makeProduct(
          'ao-khoac-blazer-smart-suit-the-ceo',
          'Áo Khoác Dù 2 Mặt Đảo Chiều CloudTouch™ Chần Bông Giữ Ấm',
          'ao-khoac-blazer',
          TryOnGarmentCategory.UPPER,
        ),
      ),
      'outerwear',
    );
    assert.equal(
      inferGarmentSlot(
        makeProduct(
          'quan-short-kaki-chinos-lung-gai-weekend',
          'Quần Short Lưng Gài DurableTex™ Dài Qua Gối',
          'quan-short',
          TryOnGarmentCategory.LOWER,
        ),
      ),
      'lower',
    );
  });
});
