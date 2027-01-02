import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  ALL_POLICY_RAG_RULE_CARD_IDS,
  ATOMIC_RAG_RULE_CARD_IDS,
  OllamaModelClient,
  SIZE_OUTLIER_RAG_RULE_CARD_ID,
  SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS,
} from '@atelier/ai-harness';
import {
  ChatFeedbackRating,
  ChatModelRoutingTier,
  ChatRagStatus,
  ChatSessionStatus,
  ConversationalIntentCategory,
  Role,
  type ChatMessageDTO,
  type ChatSessionDTO,
  type ChatSessionDetailDTO,
} from '@atelier/contracts';
import {
  AdaptiveModelRouter,
  evaluateQueryComplexity,
  sanitizeOutboundCloudPayload,
} from './adaptive-model-router.js';
import { loadConfig } from './config.js';
import { createMcpCopilotServer, type McpCopilotApp } from './server.js';

describe('Adaptive Multi-Tier Model Router, Just-in-Time Context, Social Gate & Outlier Size RAG', () => {
  const suiteRootDir = resolve(
    process.cwd(),
    '../../.project-data/tmp',
    `adaptive-router-social-rag-${randomUUID().slice(0, 8)}`,
  );
  const ragDataDir = join(suiteRootDir, 'pgdata');
  const snapshotPath = join(suiteRootDir, 'backups', 'rag-documents-snapshot.json');
  const recoveryDir = join(suiteRootDir, 'pgdata-auto-recovery');
  const internalSecret = 'adaptive-router-internal-secret-32chars!';
  const piiSecret = 'adaptive-router-pii-kek-secret-32chars!!';

  let app: McpCopilotApp;
  let baseUrl: string;
  let mockTryonServer: Server;
  let mockTryonUrl: string;
  let mockActiveGpuJobs = 0;

  async function reqJson<T = unknown>(
    method: string,
    path: string,
    options?: {
      body?: unknown;
      headers?: Record<string, string>;
    },
  ): Promise<{
    status: number;
    json: { success: boolean; data?: T; error?: Record<string, unknown> };
  }> {
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers: {
        Accept: 'application/json',
        Connection: 'close',
        'x-internal-secret': internalSecret,
        ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(options?.headers ?? {}),
      },
      ...(options?.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
    const json = (await res.json()) as {
      success: boolean;
      data?: T;
      error?: Record<string, unknown>;
    };
    return { status: res.status, json };
  }

  beforeAll(async () => {
    mkdirSync(ragDataDir, { recursive: true });

    mockTryonServer = createServer((req, res) => {
      if (req.url === '/health') {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({ activeGpuJobs: mockActiveGpuJobs }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => mockTryonServer.listen(0, '127.0.0.1', () => r()));
    const tryonAddr = mockTryonServer.address() as AddressInfo;
    mockTryonUrl = `http://127.0.0.1:${tryonAddr.port}`;

    const baseCfg = loadConfig({
      NODE_ENV: 'test',
      BFF_URL: 'http://127.0.0.1:1',
      AI_TRYON_SERVICE_URL: mockTryonUrl,
      REDIS_URL: 'redis://127.0.0.1:1',
      MEILISEARCH_HOST: 'http://127.0.0.1:1',
      RAG_PGLITE_DATA_DIR: ragDataDir,
      RAG_DB_NAME: 'rag_vector_db_adaptive_spec',
      RAG_DOCUMENTS_SNAPSHOT_PATH: snapshotPath,
      RAG_PGDATA_RECOVERY_DIR: recoveryDir,
      RAG_AUTO_SEED_ON_STARTUP: 'true',
      INTERNAL_SERVICE_SECRET: internalSecret,
      CHAT_PII_ENCRYPTION_KEY: piiSecret,
      COPILOT_FAST_MODEL: 'qwen3.5:4b',
      COPILOT_REASONING_MODEL: 'qwen2.5:14b-instruct-q4_K_M',
      COPILOT_REASONING_PROVIDER: 'ollama_local',
    });
    baseCfg.ollamaOfflineMode = true;
    baseCfg.piiRetentionIntervalMs = 0;

    app = createMcpCopilotServer(baseCfg, {
      disableHttpRealtimeCallback: true,
      lifecycleSweepIntervalMs: 0,
    });

    await app.ensureHydrated();
    await new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => r()));
    const addr = app.server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }, 90_000);

  afterAll(async () => {
    await new Promise<void>((r) => app.server.close(() => r()));
    await app.close();
    await new Promise<void>((r) => mockTryonServer.close(() => r()));
    rmSync(suiteRootDir, { recursive: true, force: true });
  });

  // ===========================================================================
  // DoD 1: Social Small-Talk Fast Path & Just-in-Time Profile/Product Separation
  // ===========================================================================
  it('DoD 1: greets customer "Lê Bảo" cleanly on "chào bạn" (TIER_0_SOCIAL, SKIPPED RAG, 0 citations, 0 productCards, zero 190cm/52kg/Blazer leak, ACTIVE status) and exposes routingTier ONLY on Admin :3001', async () => {
    const userId = `cust_lebao_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { userId },
        headers: {
          'x-user-id': userId,
          'x-user-roles': Role.CUSTOMER,
        },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    const greetingTurn = await reqJson<{
      session: ChatSessionDTO;
      assistantMessage: ChatMessageDTO;
      chatResponse: {
        routingTier?: string;
        complexityReasons?: string[];
        conversationalIntent?: string;
        ragStatus?: string;
      };
      escalated: boolean;
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'chào bạn',
        userId,
        customerDisplayName: 'Lê Bảo',
        savedBodyProfile: { heightCm: 190, weightKg: 52 },
        ambientViewingProduct: {
          productId: 'prod-blazer-linen',
          slug: 'ao-blazer-linen-dang-suong',
          name: 'Áo Blazer Linen Dáng Suông',
          category: 'Áo Blazer',
        },
      },
      headers: {
        'x-user-id': userId,
        'x-user-roles': Role.CUSTOMER,
      },
    });

    expect(greetingTurn.status).toBe(200);
    const data = greetingTurn.json.data!;
    expect(data.escalated).toBe(false);
    expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);
    expect(data.session.aiMuted).toBe(false);

    // Internal routing telemetry returned on orchestrator chatResponse
    expect(data.chatResponse.routingTier).toBe(ChatModelRoutingTier.TIER_0_SOCIAL);
    expect(data.chatResponse.conversationalIntent).toBe(
      ConversationalIntentCategory.SMALL_TALK_GREETING,
    );

    // Storefront ChatMessageDTO MUST strip internal routing telemetry
    expect(data.assistantMessage.routingTier).toBeUndefined();
    expect(data.assistantMessage.complexityReasons).toBeUndefined();
    expect(data.assistantMessage.conversationalIntent).toBeUndefined();

    // Zero RAG noise, zero product cards, zero unrequested body metrics or ambient product leaks
    expect(data.assistantMessage.ragStatus).toBe(ChatRagStatus.SKIPPED);
    expect(data.assistantMessage.ragCitations).toEqual([]);
    expect(data.assistantMessage.productCards).toEqual([]);

    const reply = data.assistantMessage.contentRedacted;
    expect(reply).toContain('Lê Bảo');
    expect(reply).toContain('TryVibe');
    expect(reply).not.toMatch(/190\s*cm|1m90|52\s*kg|\b190\b|\b52\b|blazer/i);

    // Storefront GET session detail also strips routing telemetry
    const sfDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/storefront/sessions/${sessionId}`,
      {
        headers: {
          'x-user-id': userId,
          'x-user-roles': Role.CUSTOMER,
        },
      },
    );
    expect(sfDetail.status).toBe(200);
    const sfAiMsg = sfDetail.json.data!.messages.find(
      (m) => m.id === data.assistantMessage.id,
    );
    expect(sfAiMsg?.routingTier).toBeUndefined();
    expect(sfAiMsg?.complexityReasons).toBeUndefined();
    expect(sfAiMsg?.conversationalIntent).toBeUndefined();

    // Admin :3001 GET session detail EXPOSES routingTier, complexityReasons, conversationalIntent
    const adminDetail = await reqJson<ChatSessionDetailDTO>(
      'GET',
      `/internal/chatbot/admin/sessions/${sessionId}`,
      {
        headers: {
          'x-caller-user-id': 'superadmin-01',
          'x-caller-roles': Role.SUPER_ADMIN,
        },
      },
    );
    expect(adminDetail.status).toBe(200);
    const adminAiMsg = adminDetail.json.data!.messages.find(
      (m) => m.id === data.assistantMessage.id,
    );
    expect(adminAiMsg?.routingTier).toBe(ChatModelRoutingTier.TIER_0_SOCIAL);
    expect(adminAiMsg?.complexityReasons).toContain('PURE_SOCIAL_SMALL_TALK');
    expect(adminAiMsg?.conversationalIntent).toBe(
      ConversationalIntentCategory.SMALL_TALK_GREETING,
    );
    // Normal greeting MUST NOT trigger security blocked alerts in Admin Portal
    expect(adminAiMsg?.securityFlags).toBeNull();

    // Pure thanks & farewell also stay TIER_0_SOCIAL
    const thanksTurn = await reqJson<{
      session: ChatSessionDTO;
      assistantMessage: ChatMessageDTO;
      chatResponse: { routingTier?: string; conversationalIntent?: string };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'cảm ơn bạn nhé',
        userId,
        customerDisplayName: 'Lê Bảo',
        savedBodyProfile: { heightCm: 190, weightKg: 52 },
        ambientViewingProduct: { name: 'Áo Blazer Linen Dáng Suông' },
      },
      headers: { 'x-user-id': userId, 'x-user-roles': Role.CUSTOMER },
    });
    expect(thanksTurn.status).toBe(200);
    expect(thanksTurn.json.data!.chatResponse.routingTier).toBe(
      ChatModelRoutingTier.TIER_0_SOCIAL,
    );
    expect(thanksTurn.json.data!.assistantMessage.ragStatus).toBe(ChatRagStatus.SKIPPED);
    expect(thanksTurn.json.data!.assistantMessage.contentRedacted).not.toMatch(
      /190|52\s*kg|blazer/i,
    );
    expect(thanksTurn.json.data!.session.status).toBe(ChatSessionStatus.ACTIVE);

    // Just-in-Time injection works when user explicitly asks about "mẫu này" + size!
    const jitSizeTurn = await reqJson<{
      assistantMessage: ChatMessageDTO;
      chatResponse: { routingTier?: string; complexityReasons?: string[] };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'mẫu này mình mặc size nào vừa?',
        userId,
        customerDisplayName: 'Lê Bảo',
        savedBodyProfile: { heightCm: 190, weightKg: 52 },
        ambientViewingProduct: {
          productId: 'prod-blazer-linen',
          slug: 'ao-blazer-linen-dang-suong',
          name: 'Áo Blazer Linen Dáng Suông',
          category: 'Áo Blazer',
        },
      },
      headers: { 'x-user-id': userId, 'x-user-roles': Role.CUSTOMER },
    });
    expect(jitSizeTurn.status).toBe(200);
    expect(jitSizeTurn.json.data!.chatResponse.routingTier).toBe(
      ChatModelRoutingTier.TIER_2_REASONING,
    );
    expect(jitSizeTurn.json.data!.chatResponse.complexityReasons).toContain(
      'OUTLIER_BODY_METRICS_TALL_SLIM',
    );
    expect(jitSizeTurn.json.data!.assistantMessage.contentRedacted).toMatch(
      /số đo đã lưu|190cm/i,
    );
  });

  // ===========================================================================
  // DoD 2: Outlier Body Metrics (1m90 / 52kg) -> TIER_2_REASONING + RULE_SIZE_OUTLIER_TALL_SLIM_CURVY
  // ===========================================================================
  it('DoD 2: routes "1m90 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?" to TIER_2_REASONING, cites RULE_SIZE_OUTLIER_TALL_SLIM_CURVY, warns sleeve/length, and blocks blind Size M even from live LLM', async () => {
    const guestId = `guest_outlier_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(createRes.status).toBe(201);
    const sessionId = createRes.json.data!.session.id;

    // 2A. Offline grounded deterministic path
    const turn = await reqJson<{
      session: ChatSessionDTO;
      assistantMessage: ChatMessageDTO;
      chatResponse: {
        routingTier?: string;
        complexityReasons?: string[];
        conversationalIntent?: string;
      };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Mình cao 1m90 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });

    expect(turn.status).toBe(200);
    const data = turn.json.data!;
    expect(data.chatResponse.routingTier).toBe(ChatModelRoutingTier.TIER_2_REASONING);
    expect(data.chatResponse.complexityReasons).toContain(
      'OUTLIER_BODY_METRICS_TALL_SLIM',
    );
    expect(data.session.status).toBe(ChatSessionStatus.ACTIVE);

    const citedIds = data.assistantMessage.ragCitations.map((c) => c.sourceId);
    expect(citedIds).toContain(SIZE_OUTLIER_RAG_RULE_CARD_ID);

    const reply = data.assistantMessage.contentRedacted;
    expect(reply).toMatch(/ngắn tay|cộc|độ dài tay|chiều dài/i);
    expect(reply).toMatch(/Size\s*(?:XL|L)/i);
    expect(reply).toMatch(/không nên chọn Size S|không nên chọn Size S hoặc Size M/i);

    // 2B. Live LLM hallucinating naive "Size M" for 1m90 / 52kg -> intercepted by enforceSizeSanityAndOutlierGuard!
    const liveSpy = vi
      .spyOn(app.harness.ollamaClient, 'isLiveAvailable')
      .mockReturnValue(true);
    const healthSpy = vi
      .spyOn(app.harness.ollamaClient, 'checkHealth')
      .mockResolvedValue({
        reachable: true,
        baseUrl: 'http://127.0.0.1:11434',
        models: ['qwen3.5:4b'],
        activeMainModel: 'qwen3.5:4b',
        activeFastModel: 'qwen3.5:4b',
        activeEmbedModel: 'nomic-embed-text',
        circuitState: 'CLOSED',
        latencyMs: 2,
      });
    const chatSpy = vi
      .spyOn(app.harness.ollamaClient, 'chat')
      .mockResolvedValue({
        content:
          'Với cân nặng 52kg bạn mặc Size M là đẹp nhất! (Model qwen3.5:4b TIER_2_REASONING)',
        toolCalls: [],
        model: 'qwen3.5:4b',
        aiProvider: 'ollama',
        usedFallback: false,
        promptEvalCount: 140,
        evalCount: 28,
        totalDurationMs: 120,
        evalDurationMs: 90,
        tokensPerSec: 65,
        latencyMs: 125,
        costUsd: 0,
        circuitState: 'CLOSED',
      });

    try {
      const guardedRes = await app.orchestrator.handleChat(
        {
          message: 'Mình cao 1m90 nặng 52kg mặc Áo Blazer Linen Dáng Suông size nào hợp?',
          portal: 'STOREFRONT',
          channel: 'STOREFRONT',
        },
        {
          userId: guestId,
          roles: [Role.CUSTOMER],
          bearerToken: '',
          correlationId: 'corr-outlier-live-guard',
        },
      );
      expect(guardedRes.ok).toBe(true);
      if (guardedRes.ok) {
        expect(guardedRes.data.routingTier).toBe(ChatModelRoutingTier.TIER_2_REASONING);
        expect(guardedRes.data.reply).toMatch(/ngắn tay|cộc/i);
        expect(guardedRes.data.reply).toMatch(/Size\s*(?:XL|L)/i);
        expect(guardedRes.data.reply).not.toMatch(/qwen|ollama|TIER_2_REASONING/i);
        expect(
          guardedRes.data.citations.some(
            (c) => c.sourceId === SIZE_OUTLIER_RAG_RULE_CARD_ID,
          ),
        ).toBe(true);
      }
    } finally {
      chatSpy.mockRestore();
      healthSpy.mockRestore();
      liveSpy.mockRestore();
    }
  });

  // ===========================================================================
  // DoD 3: Adaptive Model Router (Tier 1 vs Tier 2, Post-👎 Escalation, 4GB VRAM Guard, Cloud PII+WAC Scrub)
  // ===========================================================================
  it('DoD 3: classifies simple queries to TIER_1_FAST, multi-constraint & post-👎 turns to TIER_2_REASONING, answers by rule while the VTON GPU is busy, and scrubs PII + WAC/COGS before Cloud fetch', async () => {
    // 3A. Pure complexity evaluator matrix
    const simpleEval = evaluateQueryComplexity({
      messageText: 'Phí giao hàng tiêu chuẩn bao nhiêu?',
      portal: 'STOREFRONT',
    });
    expect(simpleEval.routingTier).toBe(ChatModelRoutingTier.TIER_1_FAST);
    expect(simpleEval.complexityReasons).toEqual([]);

    const multiConstraintEval = evaluateQueryComplexity({
      messageText:
        'Tư vấn set công sở màu be chất liệu linen ngân sách dưới 2 triệu và cho hỏi chính sách đổi size trong mấy ngày?',
      portal: 'STOREFRONT',
    });
    expect(multiConstraintEval.routingTier).toBe(ChatModelRoutingTier.TIER_2_REASONING);
    expect(multiConstraintEval.multiConstraintCount).toBeGreaterThanOrEqual(3);
    expect(multiConstraintEval.complexityReasons).toContain('MULTI_CONSTRAINT_QUERY');

    const complaintEval = evaluateQueryComplexity({
      messageText: 'Bạn hiểu sai ý mình rồi, trả lời chưa đúng đâu',
      portal: 'STOREFRONT',
    });
    expect(complaintEval.routingTier).toBe(ChatModelRoutingTier.TIER_2_REASONING);
    expect(complaintEval.complexityReasons).toContain('USER_REPORTED_MISUNDERSTANDING');

    // 3B. Post-👎 (`DOWN`) feedback in chat_feedback_annotations escalates next turn to TIER_2_REASONING!
    const guestId = `guest_down_${randomUUID().slice(0, 8)}`;
    const createRes = await reqJson<{ session: ChatSessionDTO }>(
      'POST',
      '/internal/chatbot/storefront/sessions',
      {
        body: { guestSessionId: guestId },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    const sessionId = createRes.json.data!.session.id;

    const firstTurn = await reqJson<{
      assistantMessage: ChatMessageDTO;
      chatResponse: { routingTier?: string };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Phí giao hàng tiêu chuẩn bao nhiêu?',
        guestSessionId: guestId,
        bypassCache: true,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(firstTurn.status).toBe(200);
    expect(firstTurn.json.data!.chatResponse.routingTier).toBe(
      ChatModelRoutingTier.TIER_1_FAST,
    );

    // Rate previous AI reply DOWN (👎)
    const fbRes = await reqJson(
      'POST',
      `/internal/chatbot/storefront/sessions/${sessionId}/feedback`,
      {
        body: {
          messageId: firstTurn.json.data!.assistantMessage.id,
          rating: ChatFeedbackRating.DOWN,
          note: 'Trả lời chưa rõ phí ship',
          guestSessionId: guestId,
        },
        headers: { 'x-guest-session-id': guestId },
      },
    );
    expect(fbRes.status).toBe(200);

    // Next turn even with a simple question MUST escalate to TIER_2_REASONING!
    const afterDownTurn = await reqJson<{
      chatResponse: { routingTier?: string; complexityReasons?: string[] };
    }>('POST', `/internal/chatbot/storefront/sessions/${sessionId}/messages`, {
      body: {
        message: 'Phí giao hàng tiêu chuẩn bao nhiêu?',
        guestSessionId: guestId,
      },
      headers: { 'x-guest-session-id': guestId },
    });
    expect(afterDownTurn.status).toBe(200);
    expect(afterDownTurn.json.data!.chatResponse.routingTier).toBe(
      ChatModelRoutingTier.TIER_2_REASONING,
    );
    expect(afterDownTurn.json.data!.chatResponse.complexityReasons).toContain(
      'PREVIOUS_TURN_RATED_DOWN',
    );

    // 3C. Local Tier 2 answers by rule while the VTON GPU is busy (`activeGpuJobs = 1`); once idle it
    //     falls back to `copilotFastModel` with deep-reasoning prompt when 14B isn't pulled!
    mockActiveGpuJobs = 1;
    const fakeOllama = new OllamaModelClient({
      baseUrl: 'http://127.0.0.1:11434',
      mainModel: 'qwen3.5:4b',
      fastModel: 'qwen3.5:4b',
      aiTryonServiceUrl: mockTryonUrl,
    });
    vi.spyOn(fakeOllama, 'isLiveAvailable').mockReturnValue(true);
    vi.spyOn(fakeOllama, 'checkHealth').mockResolvedValue({
      reachable: true,
      baseUrl: 'http://127.0.0.1:11434',
      models: ['qwen3.5:4b', 'nomic-embed-text'],
      activeMainModel: 'qwen3.5:4b',
      activeFastModel: 'qwen3.5:4b',
      activeEmbedModel: 'nomic-embed-text',
      circuitState: 'CLOSED',
      latencyMs: 1,
    });
    const localTier2Router = new AdaptiveModelRouter({
      config: loadConfig({
        NODE_ENV: 'test',
        COPILOT_FAST_MODEL: 'qwen3.5:4b',
        COPILOT_REASONING_MODEL: 'qwen2.5:14b-instruct-q4_K_M',
        COPILOT_REASONING_PROVIDER: 'ollama_local',
      }),
      ollamaClient: fakeOllama,
    });
    const tier2Input = {
      evaluation: multiConstraintEval,
      messages: [
        { role: 'system' as const, content: 'System prompt' },
        { role: 'user' as const, content: 'Tư vấn set công sở màu be dưới 2 triệu' },
      ],
      fallbackText: 'Fallback',
    };
    const busyRes = await localTier2Router.generate(tier2Input);
    mockActiveGpuJobs = 0;
    expect(busyRes).toMatchObject({ usedFallback: true, content: 'Fallback' });

    const fakeChatSpy = vi.spyOn(fakeOllama, 'chat').mockResolvedValue({
      content: 'Đã phân tích chuyên sâu theo ràng buộc công sở và bảng size.',
      toolCalls: [],
      model: 'qwen3.5:4b',
      aiProvider: 'ollama',
      usedFallback: false,
      promptEvalCount: 180,
      evalCount: 42,
      totalDurationMs: 210,
      evalDurationMs: 180,
      tokensPerSec: 45,
      latencyMs: 215,
      costUsd: 0,
      circuitState: 'CLOSED',
    });

    const localTier2Res = await localTier2Router.generate(tier2Input);
    expect(localTier2Res.usedFallback).toBe(false);
    expect(localTier2Res.deepReasoningFallback).toBe(true);
    expect(fakeChatSpy).toHaveBeenCalledTimes(1);
    expect(fakeChatSpy.mock.calls[0]?.[0]?.messages[0]?.content).toContain(
      'CHẾ ĐỘ SUY LUẬN CHUYÊN SÂU',
    );

    // 3D. Cloud OpenAI-Compatible & Gemini Adapters MUST scrub PII + WAC/COGS before outbound fetch!
    const rawSensitiveMessages = [
      {
        role: 'system' as const,
        content:
          'Internal note: costPriceVnd: 590000, weighted_avg_cost = 610000, WAC 580000, COGS 55%, giá vốn 500000đ.',
      },
      {
        role: 'user' as const,
        content:
          'Mình là Lê Bảo, SĐT 0912345678, email lebao@example.com, CCCD 079095001234, hỏi size blazer.',
      },
    ];
    const preSanitized = sanitizeOutboundCloudPayload(rawSensitiveMessages);
    expect(preSanitized.piiMasked).toBe(true);
    expect(preSanitized.restrictedFieldsRedacted).toBe(true);
    const preJoined = preSanitized.messages.map((m) => m.content).join('\n');
    expect(preJoined).not.toContain('0912345678');
    expect(preJoined).not.toContain('lebao@example.com');
    expect(preJoined).not.toContain('079095001234');
    expect(preJoined).not.toMatch(/costPriceVnd|weighted_avg_cost|\bWAC\b|\bCOGS\b|giá vốn/i);

    let capturedOpenAiBody = '';
    const mockOpenAiFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedOpenAiBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          model: 'gpt-4o-mini',
          choices: [{ message: { content: 'Phản hồi suy luận chuyên sâu từ trợ lý TryVibe AI.' } }],
          usage: { prompt_tokens: 90, completion_tokens: 20 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const cloudOpenAiRouter = new AdaptiveModelRouter({
      config: loadConfig({
        NODE_ENV: 'test',
        COPILOT_REASONING_PROVIDER: 'cloud_openai_compatible',
        COPILOT_REASONING_MODEL: 'gpt-4o-mini',
        COPILOT_CLOUD_REASONING_API_KEY: 'sk-test-cloud-key',
        COPILOT_CLOUD_REASONING_BASE_URL: 'https://cloud.example.test/v1',
      }),
      ollamaClient: fakeOllama,
      fetchImpl: mockOpenAiFetch,
    });

    const openAiRes = await cloudOpenAiRouter.generate({
      evaluation: multiConstraintEval,
      messages: rawSensitiveMessages,
      fallbackText: 'Fallback',
    });
    expect(openAiRes.providerUsed).toBe('cloud_openai_compatible');
    expect(openAiRes.cloudSanitized).toBe(true);
    expect(capturedOpenAiBody).not.toContain('0912345678');
    expect(capturedOpenAiBody).not.toContain('lebao@example.com');
    expect(capturedOpenAiBody).not.toContain('079095001234');
    expect(capturedOpenAiBody).not.toMatch(
      /costPriceVnd|weighted_avg_cost|\bWAC\b|\bCOGS\b|giá vốn/i,
    );

    let capturedGeminiBody = '';
    const mockGeminiFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      capturedGeminiBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [{ text: 'Phản hồi suy luận chuyên sâu từ TryVibe AI.' }],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 85, candidatesTokenCount: 18 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    }) as unknown as typeof fetch;

    const cloudGeminiRouter = new AdaptiveModelRouter({
      config: loadConfig({
        NODE_ENV: 'test',
        COPILOT_REASONING_PROVIDER: 'cloud_gemini',
        COPILOT_REASONING_MODEL: 'gemini-2.5-flash',
        COPILOT_CLOUD_REASONING_API_KEY: 'gm-test-cloud-key',
        COPILOT_CLOUD_REASONING_BASE_URL: 'https://gemini.example.test/v1beta',
      }),
      ollamaClient: fakeOllama,
      fetchImpl: mockGeminiFetch,
    });

    const geminiRes = await cloudGeminiRouter.generate({
      evaluation: multiConstraintEval,
      messages: rawSensitiveMessages,
      fallbackText: 'Fallback',
    });
    expect(geminiRes.providerUsed).toBe('cloud_gemini');
    expect(geminiRes.cloudSanitized).toBe(true);
    expect(capturedGeminiBody).not.toContain('0912345678');
    expect(capturedGeminiBody).not.toContain('lebao@example.com');
    expect(capturedGeminiBody).not.toMatch(
      /costPriceVnd|weighted_avg_cost|\bWAC\b|\bCOGS\b|giá vốn/i,
    );
  });

  // ===========================================================================
  // DoD 4: Architecture Invariants (transactionalDbConnections === 0, 6 RULE_* + 2 GUIDE_*, Zero Model Leaks)
  // ===========================================================================
  it('DoD 4: preserves transactionalDbConnections === 0, auto-seeds all 6 RULE_* & 2 GUIDE_* cards into PGlite & snapshot, and scrubs all model/tech/tier names', async () => {
    const readyRes = await fetch(`${baseUrl}/ready`, {
      headers: { Connection: 'close' },
    });
    expect(readyRes.status).toBe(200);
    const readyBody = (await readyRes.json()) as {
      transactionalDbConnections: number;
      ragDocumentsCount: number;
      atomicRuleCards: string[];
    };

    expect(readyBody.transactionalDbConnections).toBe(0);
    expect(ATOMIC_RAG_RULE_CARD_IDS).toHaveLength(4);
    expect(ALL_POLICY_RAG_RULE_CARD_IDS).toHaveLength(6);
    expect(readyBody.atomicRuleCards).toEqual([...ALL_POLICY_RAG_RULE_CARD_IDS].sort());
    expect(readyBody.ragDocumentsCount).toBeGreaterThanOrEqual(22);

    // Confirm all 3 new specialized knowledge cards exist in live PGlite & rag-documents-snapshot.json
    const newCardIds = [
      SIZE_OUTLIER_RAG_RULE_CARD_ID,
      ...SPECIALIZED_STYLING_RAG_GUIDE_CARD_IDS,
    ];
    for (const cardId of newCardIds) {
      const doc = await app.ragService.getDocument(cardId);
      expect(doc).toBeTruthy();
      expect(doc?.isActive).toBe(true);
    }

    expect(existsSync(snapshotPath)).toBe(true);
    const snapJson = JSON.parse(readFileSync(snapshotPath, 'utf8')) as {
      documents: Array<{ id: string }>;
    };
    const snapIds = new Set(snapJson.documents.map((d) => d.id));
    for (const cardId of newCardIds) {
      expect(snapIds.has(cardId)).toBe(true);
    }

    // Confirm zero model/tech/tier leaks on customer response even when mocked LLM emits them
    const liveSpy = vi
      .spyOn(app.harness.ollamaClient, 'isLiveAvailable')
      .mockReturnValue(true);
    const healthSpy = vi
      .spyOn(app.harness.ollamaClient, 'checkHealth')
      .mockResolvedValue({
        reachable: true,
        baseUrl: 'http://127.0.0.1:11434',
        models: ['qwen3.5:4b'],
        activeMainModel: 'qwen3.5:4b',
        activeFastModel: 'qwen3.5:4b',
        activeEmbedModel: 'nomic-embed-text',
        circuitState: 'CLOSED',
        latencyMs: 1,
      });
    const chatSpy = vi
      .spyOn(app.harness.ollamaClient, 'chat')
      .mockResolvedValue({
        content:
          'Dạ TryVibe hỗ trợ đổi size trong 7 ngày (14 ngày cho VIP). Được xử lý bởi qwen3.5:4b, gemini-2.5-flash, gpt-4o, Ollama, TIER_1_FAST.',
        toolCalls: [],
        model: 'qwen3.5:4b',
        aiProvider: 'ollama',
        usedFallback: false,
        promptEvalCount: 60,
        evalCount: 25,
        totalDurationMs: 90,
        evalDurationMs: 70,
        tokensPerSec: 60,
        latencyMs: 95,
        costUsd: 0,
        circuitState: 'CLOSED',
      });

    try {
      const leakCheckRes = await app.orchestrator.handleChat(
        {
          message: 'Chính sách đổi size trong mấy ngày vậy shop?',
          portal: 'STOREFRONT',
          channel: 'STOREFRONT',
          bypassCache: true,
        },
        {
          userId: 'guest_zero_leak',
          roles: [Role.CUSTOMER],
          bearerToken: '',
          correlationId: 'corr-zero-leak',
        },
      );
      expect(leakCheckRes.ok).toBe(true);
      if (leakCheckRes.ok) {
        expect(leakCheckRes.data.reply).not.toMatch(
          /qwen|llama|deepseek|gemini|gpt-4|gpt-5|claude|ollama|TIER_0_SOCIAL|TIER_1_FAST|TIER_2_REASONING/i,
        );
      }
    } finally {
      chatSpy.mockRestore();
      healthSpy.mockRestore();
      liveSpy.mockRestore();
    }
  });
});
