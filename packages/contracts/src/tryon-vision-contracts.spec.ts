import { describe, expect, it } from 'vitest';
import {
  AdminLiveVideoTunnelProviderSchema,
  AdminLiveVideoTunnelStatusSchema,
  AdminLiveVideoTunnelUpdateRequestSchema,
  TriEngineVtonRequestSchema,
  TryOnDetectedGarmentLayerSchema,
  TryOnGarmentCategory,
  TryOnMultiLayerScanItemSchema,
  TryOnMultiLayerScanRequestSchema,
  TryOnMultiLayerScanResponseSchema,
  TryOnMultiLayerScanSlotSchema,
  TryOnVisionGarmentAnalysisSchema,
  TryOnVisionInspectRequestSchema,
  TryOnVisionInspectResponseSchema,
  TryOnVisionPortraitCheckSchema,
  TryOnVisionQualityStatusSchema,
  TryOnVisionStylistCritiqueSchema,
  TryOnVisionSynthesisHintsSchema,
  TryOnVisionTaskSchema,
  type AdminLiveVideoTunnelProvider,
  type AdminLiveVideoTunnelStatus,
  type AdminLiveVideoTunnelUpdateRequest,
  type TriEngineVtonRequest,
  type TryOnDetectedGarmentLayer,
  type TryOnMultiLayerScanItem,
  type TryOnMultiLayerScanRequest,
  type TryOnMultiLayerScanResponse,
  type TryOnMultiLayerScanSlot,
  type TryOnVisionGarmentAnalysis,
  type TryOnVisionInspectRequest,
  type TryOnVisionInspectResponse,
  type TryOnVisionPortraitCheck,
  type TryOnVisionQualityStatus,
  type TryOnVisionStylistCritique,
  type TryOnVisionSynthesisHints,
  type TryOnVisionTask,
} from './index';

const SAMPLE_IMAGE_DATA_URL =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsL';

describe('@atelier/contracts — Pillar 2 Try-On Vision Inspect Contracts', () => {
  it('validates all TryOnVisionTask and TryOnVisionQualityStatus enum values and rejects unknown entries', () => {
    const validTasks: TryOnVisionTask[] = [
      'PORTRAIT_PREFLIGHT',
      'GARMENT_ANALYZE',
      'RESULT_STYLIST',
    ];
    for (const task of validTasks) {
      expect(TryOnVisionTaskSchema.parse(task)).toBe(task);
    }
    expect(TryOnVisionTaskSchema.safeParse('UNKNOWN_TASK').success).toBe(false);

    const validStatuses: TryOnVisionQualityStatus[] = [
      'OPTIMAL',
      'ADJUST_RECOMMENDED',
      'WARNING',
    ];
    for (const status of validStatuses) {
      expect(TryOnVisionQualityStatusSchema.parse(status)).toBe(status);
    }
    expect(TryOnVisionQualityStatusSchema.safeParse('REJECTED').success).toBe(false);
  });

  it('validates PORTRAIT_PREFLIGHT request and response payloads', () => {
    const req: TryOnVisionInspectRequest = TryOnVisionInspectRequestSchema.parse({
      task: 'PORTRAIT_PREFLIGHT',
      imageDataUrl: SAMPLE_IMAGE_DATA_URL,
      privacyConsent: true,
      targetCategory: TryOnGarmentCategory.OVERALL,
      requiresFullBody: true,
    });
    expect(req.task).toBe('PORTRAIT_PREFLIGHT');
    expect(req.targetCategory).toBe('OVERALL');
    expect(req.requiresFullBody).toBe(true);

    const portraitCheck: TryOnVisionPortraitCheck = TryOnVisionPortraitCheckSchema.parse({
      qualityStatus: 'OPTIMAL',
      qualityScore: 92,
      isFullBodyVisible: true,
      lightingOk: true,
      occlusionDetected: false,
      heavyOuterwearDetected: false,
      headlineVi: 'Ảnh chân dung toàn thân rõ nét, sẵn sàng thử đồ AI.',
      tipsVi: [
        'Giữ tư thế đứng thẳng tự nhiên.',
        'Ánh sáng đều giúp giữ màu vải chính xác.',
      ],
    });

    const res: TryOnVisionInspectResponse = TryOnVisionInspectResponseSchema.parse({
      ok: true,
      task: 'PORTRAIT_PREFLIGHT',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 640,
      vramReleased: true,
      portraitCheck,
    });
    expect(res.ok).toBe(true);
    expect(res.aiProvider).toBe('ollama_vision');
    expect(res.vramReleased).toBe(true);
    expect(res.portraitCheck?.qualityStatus).toBe('OPTIMAL');
    expect(res.portraitCheck?.qualityScore).toBe(92);
  });

  it('validates GARMENT_ANALYZE request and response payloads across slots and sleeve styles', () => {
    const req = TryOnVisionInspectRequestSchema.parse({
      task: 'GARMENT_ANALYZE',
      imageDataUrl: SAMPLE_IMAGE_DATA_URL,
      garmentSummary: 'Áo blazer linen dáng suông màu kem ngà',
      targetCategory: TryOnGarmentCategory.UPPER,
    });
    expect(req.task).toBe('GARMENT_ANALYZE');
    expect(req.garmentSummary).toBe('Áo blazer linen dáng suông màu kem ngà');

    const garmentAnalysis: TryOnVisionGarmentAnalysis =
      TryOnVisionGarmentAnalysisSchema.parse({
        recommendedSlot: 'outerwear',
        garmentCategory: TryOnGarmentCategory.UPPER,
        sleeveStyle: 'long_sleeve',
        necklineVi: 'Cổ ve chữ V thanh lịch',
        silhouetteVi: 'Dáng suông nhẹ tôn vai',
        fabricHintVi: 'Linen pha cao cấp thoáng nhẹ',
        colorNameVi: 'Kem ngà',
        stylingNoteVi: 'Phối đẹp cùng áo lụa hai dây và quần tây ống suông.',
      });

    const res = TryOnVisionInspectResponseSchema.parse({
      ok: true,
      task: 'GARMENT_ANALYZE',
      aiProvider: 'heuristic_fallback',
      model: 'tryvibe-vision-heuristic-v1',
      latencyMs: 18,
      vramReleased: false,
      garmentAnalysis,
    });
    expect(res.task).toBe('GARMENT_ANALYZE');
    expect(res.aiProvider).toBe('heuristic_fallback');
    expect(res.garmentAnalysis?.recommendedSlot).toBe('outerwear');
    expect(res.garmentAnalysis?.sleeveStyle).toBe('long_sleeve');
  });

  it('validates RESULT_STYLIST request and response payloads', () => {
    const req = TryOnVisionInspectRequestSchema.parse({
      task: 'RESULT_STYLIST',
      imageDataUrl: SAMPLE_IMAGE_DATA_URL,
      privacyConsent: true,
      garmentSummary: 'Đầm lụa satin midi màu champagne',
      targetCategory: TryOnGarmentCategory.OVERALL,
      requiresFullBody: true,
    });
    expect(req.task).toBe('RESULT_STYLIST');

    const stylistCritique: TryOnVisionStylistCritique =
      TryOnVisionStylistCritiqueSchema.parse({
        harmonyScore: 95,
        headlineVi: 'Tổng thể hài hòa, tôn dáng thanh thoát theo tinh thần Quiet Luxury.',
        fitCommentVi: 'Độ rủ thân váy cân đối ở eo và vai, tỉ lệ chiều dài midi vừa vặn.',
        colorMaterialNoteVi: 'Sắc champagne ánh satin bắt sáng dịu, tôn tông da tự nhiên.',
        pairingSuggestionsVi: [
          'Sandal cao gót quai mảnh màu nude',
          'Túi clutch da mềm màu nâu trầm',
          'Khuyên tai ngọc trai tối giản',
        ],
      });

    const res = TryOnVisionInspectResponseSchema.parse({
      ok: true,
      task: 'RESULT_STYLIST',
      aiProvider: 'ollama_vision',
      model: 'qwen3.5:4b',
      latencyMs: 820,
      vramReleased: true,
      stylistCritique,
    });
    expect(res.task).toBe('RESULT_STYLIST');
    expect(res.stylistCritique?.harmonyScore).toBe(95);
    expect(res.stylistCritique?.pairingSuggestionsVi).toHaveLength(3);
  });

  it('rejects malformed requests and out-of-range or invalid vision payloads', () => {
    // imageDataUrl too short (< 32 chars)
    expect(
      TryOnVisionInspectRequestSchema.safeParse({
        task: 'PORTRAIT_PREFLIGHT',
        imageDataUrl: 'data:image/png;base64,short',
      }).success,
    ).toBe(false);

    // garmentSummary exceeds max 240 chars
    expect(
      TryOnVisionInspectRequestSchema.safeParse({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        garmentSummary: 'a'.repeat(241),
      }).success,
    ).toBe(false);

    // Invalid targetCategory
    expect(
      TryOnVisionInspectRequestSchema.safeParse({
        task: 'GARMENT_ANALYZE',
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        targetCategory: 'FOOTWEAR',
      }).success,
    ).toBe(false);

    // Portrait check score out of 0..100 and > 4 tipsVi
    expect(
      TryOnVisionPortraitCheckSchema.safeParse({
        qualityStatus: 'WARNING',
        qualityScore: 105,
        isFullBodyVisible: false,
        lightingOk: false,
        occlusionDetected: true,
        heavyOuterwearDetected: false,
        headlineVi: 'Thiếu sáng',
        tipsVi: ['Bật thêm đèn'],
      }).success,
    ).toBe(false);

    expect(
      TryOnVisionPortraitCheckSchema.safeParse({
        qualityStatus: 'ADJUST_RECOMMENDED',
        qualityScore: 70,
        isFullBodyVisible: true,
        lightingOk: true,
        occlusionDetected: false,
        heavyOuterwearDetected: false,
        headlineVi: 'Có thể cải thiện thêm',
        tipsVi: ['Tip 1', 'Tip 2', 'Tip 3', 'Tip 4', 'Tip 5'],
      }).success,
    ).toBe(false);

    // Garment analysis invalid slot / sleeveStyle / empty text
    expect(
      TryOnVisionGarmentAnalysisSchema.safeParse({
        recommendedSlot: 'shoes',
        garmentCategory: 'UPPER',
        sleeveStyle: 'short_sleeve',
        necklineVi: 'Cổ tròn',
        silhouetteVi: 'Ôm nhẹ',
        fabricHintVi: 'Cotton',
        colorNameVi: 'Trắng',
        stylingNoteVi: 'Dễ phối',
      }).success,
    ).toBe(false);

    expect(
      TryOnVisionGarmentAnalysisSchema.safeParse({
        recommendedSlot: 'upper',
        garmentCategory: 'UPPER',
        sleeveStyle: 'three_quarter',
        necklineVi: 'Cổ tròn',
        silhouetteVi: 'Ôm nhẹ',
        fabricHintVi: 'Cotton',
        colorNameVi: 'Trắng',
        stylingNoteVi: 'Dễ phối',
      }).success,
    ).toBe(false);

    // Stylist critique harmonyScore < 0 and > 3 pairing suggestions
    expect(
      TryOnVisionStylistCritiqueSchema.safeParse({
        harmonyScore: -1,
        headlineVi: 'Chưa cân đối',
        fitCommentVi: 'Hơi rộng vai',
        colorMaterialNoteVi: 'Tông màu trung tính',
        pairingSuggestionsVi: ['Giày loafer'],
      }).success,
    ).toBe(false);

    expect(
      TryOnVisionStylistCritiqueSchema.safeParse({
        harmonyScore: 84,
        headlineVi: 'Hài hòa',
        fitCommentVi: 'Vừa vặn',
        colorMaterialNoteVi: 'Màu sắc dịu mắt',
        pairingSuggestionsVi: ['Gợi ý 1', 'Gợi ý 2', 'Gợi ý 3', 'Gợi ý 4'],
      }).success,
    ).toBe(false);

    // Response invalid aiProvider, empty model, negative latencyMs
    expect(
      TryOnVisionInspectResponseSchema.safeParse({
        ok: true,
        task: 'PORTRAIT_PREFLIGHT',
        aiProvider: 'cloud_vision',
        model: 'qwen3.5:4b',
        latencyMs: 120,
        vramReleased: true,
      }).success,
    ).toBe(false);

    expect(
      TryOnVisionInspectResponseSchema.safeParse({
        ok: true,
        task: 'PORTRAIT_PREFLIGHT',
        aiProvider: 'ollama_vision',
        model: '',
        latencyMs: 120,
        vramReleased: true,
      }).success,
    ).toBe(false);

    expect(
      TryOnVisionInspectResponseSchema.safeParse({
        ok: true,
        task: 'PORTRAIT_PREFLIGHT',
        aiProvider: 'ollama_vision',
        model: 'qwen3.5:4b',
        latencyMs: -10,
        vramReleased: true,
      }).success,
    ).toBe(false);
  });

  it('supports backward compatibility and validates multi-layer garment detection + portrait synthesis hints', () => {
    // Existing callers omitting all new optional fields remain 100% valid
    const legacyVtonReq: TriEngineVtonRequest = TriEngineVtonRequestSchema.parse({
      privacyConsent: true,
      personImageDataUrl: SAMPLE_IMAGE_DATA_URL,
      garments: [{ productId: 'spu-linen-blazer-01' }],
    });
    expect(legacyVtonReq.visionHints).toBeUndefined();

    // Synthesis hints + TriEngineVtonRequest integration
    const visionHints: TryOnVisionSynthesisHints =
      TryOnVisionSynthesisHintsSchema.parse({
        bareSkinTorsoDetected: true,
        severeBacklitDetected: false,
        sleeveStyleHint: 'short_sleeve',
      });
    const hintedVtonReq: TriEngineVtonRequest = TriEngineVtonRequestSchema.parse({
      privacyConsent: true,
      personImageDataUrl: SAMPLE_IMAGE_DATA_URL,
      garments: [{ productId: 'spu-silk-shirt-02', slot: 'upper' }],
      visionHints,
    });
    expect(hintedVtonReq.visionHints?.bareSkinTorsoDetected).toBe(true);
    expect(hintedVtonReq.visionHints?.sleeveStyleHint).toBe('short_sleeve');

    expect(
      TryOnVisionSynthesisHintsSchema.safeParse({
        sleeveStyleHint: 'cap_sleeve',
      }).success,
    ).toBe(false);

    // Portrait check with bareSkinTorsoDetected & severeBacklitDetected
    const portraitWithHints = TryOnVisionPortraitCheckSchema.parse({
      qualityStatus: 'ADJUST_RECOMMENDED',
      qualityScore: 76,
      isFullBodyVisible: true,
      lightingOk: false,
      occlusionDetected: false,
      heavyOuterwearDetected: false,
      bareSkinTorsoDetected: true,
      severeBacklitDetected: true,
      headlineVi: 'Phát hiện ngược sáng mạnh, hệ thống tự cân bằng vùng thân áo.',
      tipsVi: ['Hướng mặt về nguồn sáng tự nhiên để màu vải chuẩn hơn.'],
    });
    expect(portraitWithHints.bareSkinTorsoDetected).toBe(true);
    expect(portraitWithHints.severeBacklitDetected).toBe(true);

    // Detected garment layers + extended TryOnVisionGarmentAnalysisSchema
    const detectedLayer: TryOnDetectedGarmentLayer =
      TryOnDetectedGarmentLayerSchema.parse({
        slot: 'outerwear',
        labelVi: 'Áo khoác suit hai hàng khuy',
        colorNameVi: 'Xám than',
        sleeveStyle: 'long_sleeve',
      });
    expect(detectedLayer.slot).toBe('outerwear');

    const multiLayerAnalysis = TryOnVisionGarmentAnalysisSchema.parse({
      recommendedSlot: 'outerwear',
      garmentCategory: TryOnGarmentCategory.UPPER,
      sleeveStyle: 'long_sleeve',
      necklineVi: 'Cổ ve lật',
      silhouetteVi: 'Tailored vừa vặn',
      fabricHintVi: 'Wool pha đứng phom',
      colorNameVi: 'Xám than',
      stylingNoteVi: 'Bộ suit 3 món thanh lịch.',
      isMultiLayerSet: true,
      hasPersonWearing: true,
      detectedLayers: [
        detectedLayer,
        {
          slot: 'upper',
          labelVi: 'Áo sơ mi lụa trắng mặc trong',
        },
        {
          slot: 'lower',
          labelVi: 'Quần tây ống đứng',
          colorNameVi: 'Xám than',
        },
      ],
    });
    expect(multiLayerAnalysis.isMultiLayerSet).toBe(true);
    expect(multiLayerAnalysis.hasPersonWearing).toBe(true);
    expect(multiLayerAnalysis.detectedLayers).toHaveLength(3);

    // Reject > 3 detectedLayers or invalid detected layer fields
    expect(
      TryOnVisionGarmentAnalysisSchema.safeParse({
        ...multiLayerAnalysis,
        detectedLayers: [
          detectedLayer,
          detectedLayer,
          detectedLayer,
          detectedLayer,
        ],
      }).success,
    ).toBe(false);

    expect(
      TryOnDetectedGarmentLayerSchema.safeParse({
        slot: 'footwear',
        labelVi: 'Giày da',
      }).success,
    ).toBe(false);

    expect(
      TryOnDetectedGarmentLayerSchema.safeParse({
        slot: 'upper',
        labelVi: '',
      }).success,
    ).toBe(false);

    expect(
      TryOnDetectedGarmentLayerSchema.safeParse({
        slot: 'upper',
        labelVi: 'Áo thun',
        colorNameVi: '',
      }).success,
    ).toBe(false);
  });

  it('validates Multi-Layer Garment Set Scan contracts and enforces bounds', () => {
    const validSlots: TryOnMultiLayerScanSlot[] = [
      'upper',
      'lower',
      'onePiece',
      'outerwear',
    ];
    for (const slot of validSlots) {
      expect(TryOnMultiLayerScanSlotSchema.parse(slot)).toBe(slot);
    }
    expect(TryOnMultiLayerScanSlotSchema.safeParse('hat').success).toBe(false);

    const scanReq: TryOnMultiLayerScanRequest =
      TryOnMultiLayerScanRequestSchema.parse({
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        targetSlots: ['outerwear', 'upper', 'lower'],
        garmentSummary: 'Set blazer kem phối quần tây ống suông từ Pinterest',
      });
    expect(scanReq.targetSlots).toEqual(['outerwear', 'upper', 'lower']);

    // Minimal request with optional fields omitted
    expect(
      TryOnMultiLayerScanRequestSchema.parse({
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
      }).targetSlots,
    ).toBeUndefined();

    // Reject empty targetSlots, > 3 targetSlots, short imageDataUrl, or oversized garmentSummary
    expect(
      TryOnMultiLayerScanRequestSchema.safeParse({
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        targetSlots: [],
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanRequestSchema.safeParse({
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        targetSlots: ['outerwear', 'upper', 'lower', 'onePiece'],
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanRequestSchema.safeParse({
        imageDataUrl: 'data:image/webp;base64,short',
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanRequestSchema.safeParse({
        imageDataUrl: SAMPLE_IMAGE_DATA_URL,
        garmentSummary: 'x'.repeat(241),
      }).success,
    ).toBe(false);

    const upperItem: TryOnMultiLayerScanItem =
      TryOnMultiLayerScanItemSchema.parse({
        slot: 'upper',
        cleanGarmentDataUrl: SAMPLE_IMAGE_DATA_URL,
        coverageRatio: 0.34,
        sleeveStyle: 'long_sleeve',
        labelVi: 'Áo blazer linen',
        colorNameVi: 'Kem ngà',
      });
    const lowerItem: TryOnMultiLayerScanItem =
      TryOnMultiLayerScanItemSchema.parse({
        slot: 'lower',
        cleanGarmentDataUrl: SAMPLE_IMAGE_DATA_URL,
        coverageRatio: 0.41,
      });

    const scanRes: TryOnMultiLayerScanResponse =
      TryOnMultiLayerScanResponseSchema.parse({
        ok: true,
        isMultiLayerSet: true,
        layers: [upperItem, lowerItem],
        aiProvider: 'ollama_vision',
        latencyMs: 412,
        message: null,
      });
    expect(scanRes.isMultiLayerSet).toBe(true);
    expect(scanRes.layers).toHaveLength(2);

    // Reject out-of-range coverageRatio, short cleanGarmentDataUrl, negative latencyMs, invalid aiProvider
    expect(
      TryOnMultiLayerScanItemSchema.safeParse({
        slot: 'upper',
        cleanGarmentDataUrl: SAMPLE_IMAGE_DATA_URL,
        coverageRatio: 1.05,
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanItemSchema.safeParse({
        slot: 'upper',
        cleanGarmentDataUrl: 'too-short',
        coverageRatio: 0.25,
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanResponseSchema.safeParse({
        ok: true,
        isMultiLayerSet: false,
        layers: [upperItem],
        aiProvider: 'openai_vision',
      }).success,
    ).toBe(false);

    expect(
      TryOnMultiLayerScanResponseSchema.safeParse({
        ok: true,
        isMultiLayerSet: false,
        layers: [upperItem],
        latencyMs: -1,
      }).success,
    ).toBe(false);
  });

  it('validates Admin 1-Click Kaggle Tunnel Hot-Connect contracts and enforces bounds', () => {
    const validProviders: AdminLiveVideoTunnelProvider[] = [
      'remote_gpu',
      'disabled',
      'auto',
      'decart_lucy',
      'fal_lucy',
    ];
    for (const provider of validProviders) {
      expect(AdminLiveVideoTunnelProviderSchema.parse(provider)).toBe(provider);
    }
    expect(AdminLiveVideoTunnelProviderSchema.safeParse('none').success).toBe(
      false,
    );

    const envPasteUpdate: AdminLiveVideoTunnelUpdateRequest =
      AdminLiveVideoTunnelUpdateRequestSchema.parse({
        rawEnvBlock:
          'TRYON_LIVE_VIDEO_PROVIDER=remote_gpu\nREMOTE_STREAM_VTON_URL=https://tryvibe-gpu.trycloudflare.com\nREMOTE_STREAM_VTON_SECRET=tv-secret-01',
        persistToEnv: true,
      });
    expect(envPasteUpdate.persistToEnv).toBe(true);

    const fieldUpdate: AdminLiveVideoTunnelUpdateRequest =
      AdminLiveVideoTunnelUpdateRequestSchema.parse({
        remoteStreamVtonUrl: 'https://tryvibe-gpu.trycloudflare.com',
        remoteStreamVtonSecret: 'tv-secret-01',
        liveVideoProvider: 'remote_gpu',
        persistToEnv: false,
      });
    expect(fieldUpdate.liveVideoProvider).toBe('remote_gpu');

    // Reject oversized rawEnvBlock / URL / secret
    expect(
      AdminLiveVideoTunnelUpdateRequestSchema.safeParse({
        rawEnvBlock: 'E'.repeat(4097),
      }).success,
    ).toBe(false);

    expect(
      AdminLiveVideoTunnelUpdateRequestSchema.safeParse({
        remoteStreamVtonUrl: `https://example.com/${'a'.repeat(500)}`,
      }).success,
    ).toBe(false);

    expect(
      AdminLiveVideoTunnelUpdateRequestSchema.safeParse({
        remoteStreamVtonSecret: 's'.repeat(513),
      }).success,
    ).toBe(false);

    // Full healthy Kaggle T4x2 tunnel status
    const connectedStatus: AdminLiveVideoTunnelStatus =
      AdminLiveVideoTunnelStatusSchema.parse({
        ok: true,
        configured: true,
        liveVideoProvider: 'remote_gpu',
        remoteStreamVtonUrl: 'https://tryvibe-gpu.trycloudflare.com',
        secretConfigured: true,
        secretMasked: 'tv-s****t-01',
        healthy: true,
        gpuName: 'Tesla T4 x2',
        gpuCount: 2,
        vramTotalGb: 32,
        dualGpuActive: true,
        occlusionMaskReady: true,
        lcmLoraLoaded: true,
        frameTunnelReady: true,
        latencyMs: 84,
        checkedAt: '2026-12-05T16:25:00.000Z',
        persistedToEnv: true,
        message: 'Đã kết nối thành công cụm GPU Kaggle T4x2.',
      });
    expect(connectedStatus.dualGpuActive).toBe(true);
    expect(connectedStatus.gpuCount).toBe(2);

    // Minimal unconfigured tunnel status (nullable/optional fields omitted or null)
    const unconfiguredStatus: AdminLiveVideoTunnelStatus =
      AdminLiveVideoTunnelStatusSchema.parse({
        ok: true,
        configured: false,
        liveVideoProvider: 'disabled',
        remoteStreamVtonUrl: null,
        secretConfigured: false,
        secretMasked: null,
        healthy: false,
        gpuName: null,
        latencyMs: null,
        checkedAt: '2026-12-05T16:25:00.000Z',
        message: null,
      });
    expect(unconfiguredStatus.configured).toBe(false);
    expect(unconfiguredStatus.remoteStreamVtonUrl).toBeNull();

    // Reject non-integer/negative gpuCount, negative vramTotalGb, or empty checkedAt
    expect(
      AdminLiveVideoTunnelStatusSchema.safeParse({
        ...unconfiguredStatus,
        gpuCount: -1,
      }).success,
    ).toBe(false);

    expect(
      AdminLiveVideoTunnelStatusSchema.safeParse({
        ...unconfiguredStatus,
        gpuCount: 1.5,
      }).success,
    ).toBe(false);

    expect(
      AdminLiveVideoTunnelStatusSchema.safeParse({
        ...unconfiguredStatus,
        vramTotalGb: -16,
      }).success,
    ).toBe(false);

    expect(
      AdminLiveVideoTunnelStatusSchema.safeParse({
        ...unconfiguredStatus,
        checkedAt: '',
      }).success,
    ).toBe(false);
  });
});
