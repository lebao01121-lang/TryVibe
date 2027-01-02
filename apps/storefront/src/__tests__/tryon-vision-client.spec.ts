import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  HTTP_HEADERS,
  TryOnGarmentCategory,
  type TryOnMultiLayerScanResponse,
  type TryOnVisionInspectResponse,
} from '@atelier/contracts';
import { setStoredSession } from '../lib/api-client';
import {
  TRYON_MULTILAYER_SCAN_ENDPOINT,
  TRYON_VISION_INSPECT_ENDPOINT,
  inspectTryOnVision,
  mapMultiLayerScanToGarmentPayloads,
  prepareVisionDataUrlFromImageSource,
  scanMultiLayerGarmentSet,
} from '../features/virtual-tryon/vton/tryOnVisionClient';

const SAMPLE_DATA_URL = `data:image/jpeg;base64,${'A'.repeat(64)}`;

class MemoryStorage implements Storage {
  private map = new Map<string, string>();

  get length(): number {
    return this.map.size;
  }

  clear(): void {
    this.map.clear();
  }

  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }

  key(index: number): string | null {
    return Array.from(this.map.keys())[index] ?? null;
  }

  removeItem(key: string): void {
    this.map.delete(key);
  }

  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

describe('tryOnVisionClient — inspectTryOnVision & prepareVisionDataUrlFromImageSource', () => {
  const originalFetch = globalThis.fetch;
  const originalWindow = (globalThis as { window?: unknown }).window;

  beforeEach(() => {
    const localStorage = new MemoryStorage();
    const sessionStorage = new MemoryStorage();
    localStorage.setItem('atelier_guest_session_id', 'guest-vision-test-001');
    (globalThis as { window?: unknown }).window = {
      localStorage,
      sessionStorage,
      location: { origin: 'http://127.0.0.1:3000' },
    };
    setStoredSession(null);
  });

  afterEach(() => {
    setStoredSession(null);
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      (globalThis as { window?: unknown }).window = originalWindow;
    }
  });

  it('attaches Authorization Bearer + x-guest-session-id and parses enveloped PORTRAIT_PREFLIGHT response', async () => {
    setStoredSession({
      accessToken: 'jwt-tryon-member-token',
      csrfToken: 'csrf-xyz',
      user: null,
    });

    const expectedPayload: TryOnVisionInspectResponse = {
      ok: true,
      task: 'PORTRAIT_PREFLIGHT',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 420,
      vramReleased: true,
      portraitCheck: {
        qualityStatus: 'OPTIMAL',
        qualityScore: 91,
        isFullBodyVisible: true,
        lightingOk: true,
        occlusionDetected: false,
        heavyOuterwearDetected: false,
        bareSkinTorsoDetected: true,
        severeBacklitDetected: false,
        headlineVi: 'Ánh sáng đều & khung hình đạt chuẩn thử đồ AI',
        tipsVi: ['Giữ nguyên tư thế thẳng vai để nếp vải lên tự nhiên nhất.'],
      },
    };

    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method ?? 'GET';
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          success: true,
          data: expectedPayload,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch;

    const result = await inspectTryOnVision({
      task: 'PORTRAIT_PREFLIGHT',
      imageDataUrl: SAMPLE_DATA_URL,
      privacyConsent: true,
      requiresFullBody: true,
      targetCategory: TryOnGarmentCategory.OVERALL,
    });

    assert.equal(capturedUrl, TRYON_VISION_INSPECT_ENDPOINT);
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedHeaders['Content-Type'], 'application/json');
    assert.equal(
      capturedHeaders[HTTP_HEADERS.AUTHORIZATION],
      'Bearer jwt-tryon-member-token',
    );
    assert.ok(
      typeof capturedHeaders[HTTP_HEADERS.GUEST_SESSION_ID] === 'string' &&
        capturedHeaders[HTTP_HEADERS.GUEST_SESSION_ID].length > 0,
    );

    const sentJson = JSON.parse(capturedBody) as Record<string, unknown>;
    assert.equal(sentJson.task, 'PORTRAIT_PREFLIGHT');
    assert.equal(sentJson.privacyConsent, true);

    assert.deepEqual(result, expectedPayload);
    assert.equal(result?.portraitCheck?.bareSkinTorsoDetected, true);
    assert.equal(result?.portraitCheck?.severeBacklitDetected, false);
  });

  it('parses severeBacklitDetected on PORTRAIT_PREFLIGHT and detectedLayers on GARMENT_ANALYZE', async () => {
    const backlitPayload: TryOnVisionInspectResponse = {
      ok: true,
      task: 'PORTRAIT_PREFLIGHT',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 390,
      vramReleased: true,
      portraitCheck: {
        qualityStatus: 'ADJUST_RECOMMENDED',
        qualityScore: 62,
        isFullBodyVisible: true,
        lightingOk: false,
        occlusionDetected: false,
        heavyOuterwearDetected: false,
        bareSkinTorsoDetected: false,
        severeBacklitDetected: true,
        headlineVi: 'Ảnh hơi ngược sáng — AI đã bật bù sáng tự động',
        tipsVi: ['Xoay nhẹ hướng mặt về phía nguồn sáng để màu vải chuẩn hơn.'],
      },
    };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, data: backlitPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const backlitRes = await inspectTryOnVision({
      task: 'PORTRAIT_PREFLIGHT',
      imageDataUrl: SAMPLE_DATA_URL,
      privacyConsent: true,
    });
    assert.equal(backlitRes?.portraitCheck?.severeBacklitDetected, true);
    assert.equal(backlitRes?.portraitCheck?.bareSkinTorsoDetected, false);

    const multiLayerGarmentPayload: TryOnVisionInspectResponse = {
      ok: true,
      task: 'GARMENT_ANALYZE',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 440,
      vramReleased: true,
      garmentAnalysis: {
        recommendedSlot: 'outerwear',
        garmentCategory: TryOnGarmentCategory.UPPER,
        sleeveStyle: 'long_sleeve',
        necklineVi: 'Ve áo notch lapel cổ điển',
        silhouetteVi: 'Phối 3 lớp thanh lịch',
        fabricHintVi: 'Dạ pha len & sơ mi cotton',
        colorNameVi: 'Nâu espresso & kem ngà',
        stylingNoteVi: 'Có thể bóc tách từng lớp để phối riêng hoặc mặc trọn bộ.',
        isMultiLayerSet: true,
        hasPersonWearing: true,
        detectedLayers: [
          {
            slot: 'outerwear',
            labelVi: 'Áo blazer nâu espresso',
            colorNameVi: 'Nâu espresso',
            sleeveStyle: 'long_sleeve',
          },
          {
            slot: 'upper',
            labelVi: 'Áo sơ mi lụa kem',
            colorNameVi: 'Kem ngà',
            sleeveStyle: 'long_sleeve',
          },
          {
            slot: 'lower',
            labelVi: 'Quần âu ống suông',
            colorNameVi: 'Be cát',
          },
        ],
      },
    };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify(multiLayerGarmentPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const garmentRes = await inspectTryOnVision({
      task: 'GARMENT_ANALYZE',
      imageDataUrl: SAMPLE_DATA_URL,
    });
    assert.equal(garmentRes?.garmentAnalysis?.isMultiLayerSet, true);
    assert.equal(garmentRes?.garmentAnalysis?.hasPersonWearing, true);
    assert.equal(garmentRes?.garmentAnalysis?.detectedLayers?.length, 3);
    assert.equal(
      garmentRes?.garmentAnalysis?.detectedLayers?.[0]?.slot,
      'outerwear',
    );
  });

  it('supports guest sessions (no Authorization header) and flat GARMENT_ANALYZE response', async () => {
    const expectedGarment: TryOnVisionInspectResponse = {
      ok: true,
      task: 'GARMENT_ANALYZE',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 315,
      vramReleased: true,
      garmentAnalysis: {
        recommendedSlot: 'upper',
        garmentCategory: TryOnGarmentCategory.UPPER,
        sleeveStyle: 'long_sleeve',
        necklineVi: 'Cổ sơ mi thanh lịch',
        silhouetteVi: 'Dáng suông nhẹ',
        fabricHintVi: 'Lụa tơ tằm mềm rũ',
        colorNameVi: 'Kem ngà ấm',
        stylingNoteVi: 'Rất hợp phối quần tây ống đứng hoặc quần jeans nam.',
      },
    };

    let capturedHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(expectedGarment), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const result = await inspectTryOnVision({
      task: 'GARMENT_ANALYZE',
      imageDataUrl: SAMPLE_DATA_URL,
    });

    assert.equal(capturedHeaders[HTTP_HEADERS.AUTHORIZATION], undefined);
    assert.ok(capturedHeaders[HTTP_HEADERS.GUEST_SESSION_ID]);
    assert.deepEqual(result, expectedGarment);
  });

  it('parses RESULT_STYLIST response with harmonyScore and pairingSuggestionsVi', async () => {
    const stylistPayload: TryOnVisionInspectResponse = {
      ok: true,
      task: 'RESULT_STYLIST',
      aiProvider: 'heuristic_fallback',
      model: 'deterministic_cv_v1',
      latencyMs: 18,
      vramReleased: false,
      stylistCritique: {
        harmonyScore: 88,
        headlineVi: 'Tổng thể cân đối, tôn đường nét tự nhiên',
        fitCommentVi: 'Độ rơi vai và thân áo hài hòa với vóc dáng khung ảnh.',
        colorMaterialNoteVi: 'Sắc kem ngà làm sáng da và giữ nét Quiet Luxury.',
        pairingSuggestionsVi: [
          'Phối thêm túi cầm tay da mềm tông nâu espresso',
          'Kết hợp khuyên tai vàng đồng mảnh để tạo điểm sáng',
        ],
      },
    };

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ success: true, data: stylistPayload }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch;

    const result = await inspectTryOnVision({
      task: 'RESULT_STYLIST',
      imageDataUrl: SAMPLE_DATA_URL,
      privacyConsent: true,
      garmentSummary: 'Áo sơ mi lụa kem ngà',
    });

    assert.deepEqual(result, stylistPayload);
  });

  it('returns null gracefully on network failure, HTTP 500, HTTP 401, invalid schema, and AbortError', async () => {
    // 1. Network failure
    globalThis.fetch = (async () => {
      throw new TypeError('Failed to fetch');
    }) as typeof fetch;
    assert.equal(
      await inspectTryOnVision({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_DATA_URL,
      }),
      null,
    );

    // 2. HTTP 500
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Internal Server Error' }), {
        status: 500,
      })) as typeof fetch;
    assert.equal(
      await inspectTryOnVision({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_DATA_URL,
      }),
      null,
    );

    // 3. HTTP 401
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401,
      })) as typeof fetch;
    assert.equal(
      await inspectTryOnVision({
        task: 'PORTRAIT_PREFLIGHT',
        imageDataUrl: SAMPLE_DATA_URL,
        privacyConsent: true,
      }),
      null,
    );

    // 4. Schema mismatch
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: true, task: 'INVALID_TASK' }), {
        status: 200,
      })) as typeof fetch;
    assert.equal(
      await inspectTryOnVision({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_DATA_URL,
      }),
      null,
    );

    // 5. AbortError mid-flight
    const controller = new AbortController();
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const abortErr = new Error('The operation was aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
        });
        controller.abort();
      });
    }) as typeof fetch;

    const abortedResult = await inspectTryOnVision(
      {
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_DATA_URL,
      },
      { signal: controller.signal },
    );
    assert.equal(abortedResult, null);
  });

  it('prepareVisionDataUrlFromImageSource keeps small data URLs and converts fetched URLs safely', async () => {
    const inline = await prepareVisionDataUrlFromImageSource(SAMPLE_DATA_URL);
    assert.equal(inline, SAMPLE_DATA_URL);

    globalThis.fetch = (async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
        status: 200,
        headers: { 'Content-Type': 'image/jpeg' },
      })) as typeof fetch;

    const converted = await prepareVisionDataUrlFromImageSource(
      'https://cdn.atelier.local/tryon/result.jpg',
    );
    assert.ok(converted?.startsWith('data:image/jpeg;base64,'));

    globalThis.fetch = (async () => {
      throw new Error('Offline');
    }) as typeof fetch;
    assert.equal(
      await prepareVisionDataUrlFromImageSource('https://cdn.atelier.local/fail.jpg'),
      null,
    );
    assert.equal(await prepareVisionDataUrlFromImageSource('   '), null);
  });

  it('scanMultiLayerGarmentSet unwraps { data } envelope, sends guest + Bearer headers, and maps multi-layer payloads', async () => {
    setStoredSession({
      accessToken: 'jwt-multilayer-member-777',
      csrfToken: 'csrf-abc',
      user: null,
    });

    const cleanUpperUrl = `data:image/png;base64,${'B'.repeat(64)}`;
    const cleanOuterUrl = `data:image/png;base64,${'C'.repeat(64)}`;
    const cleanLowerUrl = `data:image/png;base64,${'D'.repeat(64)}`;

    const expectedScan: TryOnMultiLayerScanResponse = {
      ok: true,
      isMultiLayerSet: true,
      aiProvider: 'ollama_vision',
      latencyMs: 680,
      message: null,
      layers: [
        {
          slot: 'outerwear',
          cleanGarmentDataUrl: cleanOuterUrl,
          coverageRatio: 0.34,
          sleeveStyle: 'long_sleeve',
          labelVi: 'Áo khoác Blazer dạ mỏng',
          colorNameVi: 'Nâu hạt dẻ',
        },
        {
          slot: 'upper',
          cleanGarmentDataUrl: cleanUpperUrl,
          coverageRatio: 0.22,
          sleeveStyle: 'short_sleeve',
          labelVi: 'Áo thun lụa cổ tròn',
          colorNameVi: 'Trắng kem',
        },
        {
          slot: 'lower',
          cleanGarmentDataUrl: cleanLowerUrl,
          coverageRatio: 0.38,
          labelVi: 'Quần âu xếp ly ống rộng',
          colorNameVi: 'Đen than',
        },
      ],
    };

    let capturedUrl = '';
    let capturedMethod = '';
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = '';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedMethod = init?.method ?? 'GET';
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          success: true,
          data: expectedScan,
        }),
        {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        },
      );
    }) as typeof fetch;

    const scanResult = await scanMultiLayerGarmentSet({
      imageDataUrl: SAMPLE_DATA_URL,
      garmentSummary: 'Pinterest 3-piece editorial outfit',
    });

    assert.equal(capturedUrl, TRYON_MULTILAYER_SCAN_ENDPOINT);
    assert.equal(capturedMethod, 'POST');
    assert.equal(capturedHeaders['Content-Type'], 'application/json');
    assert.equal(
      capturedHeaders[HTTP_HEADERS.AUTHORIZATION],
      'Bearer jwt-multilayer-member-777',
    );
    assert.equal(
      capturedHeaders[HTTP_HEADERS.GUEST_SESSION_ID],
      'guest-vision-test-001',
    );

    const sentPayload = JSON.parse(capturedBody) as Record<string, unknown>;
    assert.equal(sentPayload.garmentSummary, 'Pinterest 3-piece editorial outfit');
    assert.deepEqual(scanResult, expectedScan);

    const mappedPayloads = mapMultiLayerScanToGarmentPayloads(scanResult);
    assert.equal(mappedPayloads.length, 3);
    assert.deepEqual(
      mappedPayloads.map((item) => item.slot),
      ['outerwear', 'upper', 'lower'],
    );
    assert.equal(mappedPayloads[0]?.name, 'Áo khoác Blazer dạ mỏng');
    assert.equal(mappedPayloads[0]?.colorName, 'Nâu hạt dẻ');
    assert.equal(mappedPayloads[0]?.sleeveStyle, 'long_sleeve');
    assert.equal(mappedPayloads[0]?.garmentStudioDataUrl, cleanOuterUrl);
    assert.equal(
      mappedPayloads[2]?.garmentCategory,
      TryOnGarmentCategory.LOWER,
    );
  });

  it('scanMultiLayerGarmentSet supports guest headers (no Bearer) with flat JSON and returns null on 500/timeout/invalid schema', async () => {
    const flatScanPayload: TryOnMultiLayerScanResponse = {
      ok: true,
      isMultiLayerSet: false,
      aiProvider: 'heuristic_fallback',
      latencyMs: 95,
      layers: [
        {
          slot: 'upper',
          cleanGarmentDataUrl: `data:image/png;base64,${'E'.repeat(64)}`,
          coverageRatio: 0.41,
          sleeveStyle: 'sleeveless',
          labelVi: 'Áo gile dệt kim',
        },
      ],
    };

    let guestHeaders: Record<string, string> = {};
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      guestHeaders = (init?.headers ?? {}) as Record<string, string>;
      return new Response(JSON.stringify(flatScanPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const guestRes = await scanMultiLayerGarmentSet({
      imageDataUrl: SAMPLE_DATA_URL,
      targetSlots: ['upper'],
    });
    assert.equal(guestHeaders[HTTP_HEADERS.AUTHORIZATION], undefined);
    assert.equal(
      guestHeaders[HTTP_HEADERS.GUEST_SESSION_ID],
      'guest-vision-test-001',
    );
    assert.deepEqual(guestRes, flatScanPayload);

    // 1. HTTP 500 -> null
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: 'Worker busy' }), {
        status: 500,
      })) as typeof fetch;
    assert.equal(
      await scanMultiLayerGarmentSet({ imageDataUrl: SAMPLE_DATA_URL }),
      null,
    );

    // 2. Invalid schema (unknown slot / missing cleanGarmentDataUrl) -> null
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          ok: true,
          isMultiLayerSet: true,
          layers: [{ slot: 'shoes_invalid', cleanGarmentDataUrl: 'short' }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    assert.equal(
      await scanMultiLayerGarmentSet({ imageDataUrl: SAMPLE_DATA_URL }),
      null,
    );

    // 3. Timeout -> null gracefully without throwing
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const timeoutErr = new Error('Timed out');
          timeoutErr.name = 'AbortError';
          reject(timeoutErr);
        });
      });
    }) as typeof fetch;
    assert.equal(
      await scanMultiLayerGarmentSet(
        { imageDataUrl: SAMPLE_DATA_URL },
        { timeoutMs: 25 },
      ),
      null,
    );

    // 4. Short / invalid input -> null without network call
    assert.equal(await scanMultiLayerGarmentSet({ imageDataUrl: 'short' }), null);
  });

  it('attaches X-CSRF-Token from browser document.cookie when available and falls back to session csrfToken', async () => {
    const originalDocument = (globalThis as { document?: unknown }).document;
    try {
      (globalThis as { document?: unknown }).document = {
        cookie: 'other=1; atelier_csrf_token=csrf_cookie_from_browser_123',
      };

      const capturedHeadersList: Record<string, string>[] = [];
      globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
        capturedHeadersList.push((init?.headers ?? {}) as Record<string, string>);
        return new Response(
          JSON.stringify({
            ok: true,
            task: 'GARMENT_ANALYZE',
            aiProvider: 'heuristic_fallback',
            model: 'deterministic_cv_v1',
            latencyMs: 12,
            vramReleased: false,
            garmentAnalysis: {
              recommendedSlot: 'upper',
              garmentCategory: TryOnGarmentCategory.UPPER,
              sleeveStyle: 'long_sleeve',
              necklineVi: 'Cổ tròn',
              silhouetteVi: 'Dáng suông',
              fabricHintVi: 'Linen',
              colorNameVi: 'Kem',
              stylingNoteVi: 'Dễ phối.',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      await inspectTryOnVision({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_DATA_URL,
      });

      assert.equal(
        capturedHeadersList[0]?.[HTTP_HEADERS.CSRF_TOKEN],
        'csrf_cookie_from_browser_123',
      );
    } finally {
      if (originalDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = originalDocument;
      }
    }
  });
});
