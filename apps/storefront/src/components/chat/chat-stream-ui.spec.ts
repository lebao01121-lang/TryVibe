import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { CHAT_SOCKET_EVENTS, ChatSenderType } from '@atelier/contracts';
import {
  CHAT_STREAM_FALLBACK_TIMEOUT_MS,
  DEFAULT_AI_TYPING_LABEL,
  DEFAULT_HUMAN_SENDING_LABEL,
  INITIAL_CHAT_STREAM_TRACKER,
  applyChatStreamChunk,
  buildStreamingMessageId,
  classifyTypingEvent,
  markStreamFallbackSettled,
  mergeStreamingMessageIntoList,
  parseChatStreamChunk,
  reconcileStreamOnPersistedMessage,
  resolveAiTypingStageLabel,
} from './chat-stream-ui';
import {
  unwrapChatSocketPayload,
  type UiChatMessage,
} from './storefront-chat-api';
import {
  CHAT_DISCONNECTED_RECOVERY_SYNC_MS,
  CHAT_PENDING_RESPONSE_WATCHDOG_MS,
  FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI,
  formatStorefrontChatClientError,
  isRawSqlOrPgliteErrorMessage,
  isWaitingForPendingChatReply,
  resolveChatFallbackSyncPlan,
  sanitizeStorefrontChatBubbleText,
  shouldRunPendingResponseWatchdogTick,
} from './StorefrontChatDrawer';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));

function makeAiMessage(overrides: Partial<UiChatMessage> = {}): UiChatMessage {
  return {
    id: 'msg-ai-1',
    sessionId: 'sess-1',
    senderType: ChatSenderType.AI_ASSISTANT,
    content: 'Xin chào quý khách!',
    createdAt: '2026-12-19T07:30:05.000Z',
    ...overrides,
  };
}

function makeUserMessage(overrides: Partial<UiChatMessage> = {}): UiChatMessage {
  return {
    id: 'msg-user-1',
    sessionId: 'sess-1',
    senderType: ChatSenderType.USER,
    content: 'Kiểm tra giúp mình đơn ORD-1001',
    createdAt: '2026-12-19T07:30:00.000Z',
    ...overrides,
  };
}

describe('Giai đoạn 3: Storefront chat-stream-ui pure helpers', () => {
  it('unwraps both flat and BFF-wrapped chat:stream and chat:typing payloads', () => {
    const wrappedStream = unwrapChatSocketPayload({
      event: CHAT_SOCKET_EVENTS.STREAM,
      sessionId: 'sess-1',
      payload: {
        streamId: 'stream-101',
        delta: 'Chào ',
        accumulatedText: 'Chào ',
        done: false,
        stageLabel: 'Đang soạn câu trả lời…',
      },
      timestamp: '2026-12-19T07:30:01.000Z',
    });
    const chunk = parseChatStreamChunk(wrappedStream);
    assert.ok(chunk);
    assert.equal(chunk.sessionId, 'sess-1');
    assert.equal(chunk.streamId, 'stream-101');
    assert.equal(chunk.delta, 'Chào ');
    assert.equal(chunk.accumulatedText, 'Chào ');
    assert.equal(chunk.done, false);
    assert.equal(chunk.stageLabel, 'Đang soạn câu trả lời…');

    const flatTyping = unwrapChatSocketPayload({
      event: CHAT_SOCKET_EVENTS.TYPING,
      sessionId: 'sess-1',
      senderType: ChatSenderType.AI_ASSISTANT,
      isTyping: true,
      stageLabel: 'Đang tra cứu đơn hàng…',
      timestamp: '2026-12-19T07:30:00.500Z',
    });
    assert.equal(flatTyping.isTyping, true);
    assert.equal(flatTyping.stageLabel, 'Đang tra cứu đơn hàng…');
    assert.equal(flatTyping.senderType, ChatSenderType.AI_ASSISTANT);
  });

  it('ignores chat:stream chunks for other sessions or retired/stale streamIds', () => {
    const wrongSession = parseChatStreamChunk(
      unwrapChatSocketPayload({
        sessionId: 'sess-other',
        streamId: 's-1',
        delta: 'Hi',
        accumulatedText: 'Hi',
        done: false,
      }),
    )!;
    const afterWrong = applyChatStreamChunk(
      INITIAL_CHAT_STREAM_TRACKER,
      wrongSession,
      'sess-1',
      '2026-12-19T07:30:01.000Z',
    );
    assert.equal(afterWrong.active, null);

    // Start stream s-1, then supersede with s-2, then receive stale chunk from s-1
    let tracker = applyChatStreamChunk(
      INITIAL_CHAT_STREAM_TRACKER,
      {
        sessionId: 'sess-1',
        streamId: 's-1',
        delta: 'Cũ',
        accumulatedText: 'Cũ',
        done: false,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:01.000Z',
      },
      'sess-1',
    );
    tracker = applyChatStreamChunk(
      tracker,
      {
        sessionId: 'sess-1',
        streamId: 's-2',
        delta: 'Mới',
        accumulatedText: 'Mới',
        done: false,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:02.000Z',
      },
      'sess-1',
    );
    const afterStale = applyChatStreamChunk(
      tracker,
      {
        sessionId: 'sess-1',
        streamId: 's-1',
        delta: ' tiếp',
        accumulatedText: 'Cũ tiếp',
        done: true,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:03.000Z',
      },
      'sess-1',
    );
    assert.equal(afterStale.active?.streamId, 's-2');
    assert.equal(afterStale.active?.accumulatedText, 'Mới');
  });

  it('prevents text regression on out-of-order chunks and merges one streaming bubble before persisted message', () => {
    let tracker = applyChatStreamChunk(
      INITIAL_CHAT_STREAM_TRACKER,
      {
        sessionId: 'sess-1',
        streamId: 's-10',
        delta: 'Xin chào quý khách',
        accumulatedText: 'Xin chào quý khách',
        done: false,
        stageLabel: 'Đang tổng hợp gợi ý…',
        emittedAt: '2026-12-19T07:30:01.000Z',
      },
      'sess-1',
    );
    // Out-of-order shorter chunk must not shrink text
    tracker = applyChatStreamChunk(
      tracker,
      {
        sessionId: 'sess-1',
        streamId: 's-10',
        delta: 'Xin',
        accumulatedText: 'Xin',
        done: false,
        stageLabel: undefined,
        emittedAt: '2026-12-19T07:30:01.100Z',
      },
      'sess-1',
    );
    assert.equal(tracker.active?.accumulatedText, 'Xin chào quý khách');

    const baseMessages = [makeUserMessage()];
    const merged = mergeStreamingMessageIntoList(baseMessages, tracker.active);
    assert.equal(merged.length, 2);
    assert.equal(merged[1]?.id, buildStreamingMessageId('s-10'));
    assert.equal(merged[1]?.content, 'Xin chào quý khách');
    assert.equal(merged[1]?.isStreaming, true);
  });

  it('replaces streaming bubble cleanly on persisted AI chat:message with zero duplication and blocks late chunks', () => {
    let tracker = applyChatStreamChunk(
      INITIAL_CHAT_STREAM_TRACKER,
      {
        sessionId: 'sess-1',
        streamId: 's-20',
        delta: 'Xin chào quý khách!',
        accumulatedText: 'Xin chào quý khách!',
        done: true,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:04.000Z',
      },
      'sess-1',
    );

    const persistedAi = makeAiMessage({ content: 'Xin chào quý khách!' });
    // Even BEFORE reconcile runs, deduplication guard prevents double bubble if content already persisted
    const dedupedBeforeReconcile = mergeStreamingMessageIntoList(
      [makeUserMessage(), persistedAi],
      tracker.active,
    );
    assert.equal(dedupedBeforeReconcile.length, 2);

    // Reconcile retires streamId s-20
    tracker = reconcileStreamOnPersistedMessage(tracker, persistedAi);
    assert.equal(tracker.active, null);

    // Late/reordered packet for s-20 must NOT resurrect the streaming bubble
    tracker = applyChatStreamChunk(
      tracker,
      {
        sessionId: 'sess-1',
        streamId: 's-20',
        delta: '!',
        accumulatedText: 'Xin chào quý khách!',
        done: true,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:05.500Z',
      },
      'sess-1',
    );
    assert.equal(tracker.active, null);
  });

  it('keeps streamed text visible after 8s fallback timeout when done:true arrives without chat:message', () => {
    assert.equal(CHAT_STREAM_FALLBACK_TIMEOUT_MS, 8_000);
    let tracker = applyChatStreamChunk(
      INITIAL_CHAT_STREAM_TRACKER,
      {
        sessionId: 'sess-1',
        streamId: 's-30',
        delta: 'Đơn hàng đang giao trong hôm nay.',
        accumulatedText: 'Đơn hàng đang giao trong hôm nay.',
        done: true,
        stageLabel: null,
        emittedAt: '2026-12-19T07:30:04.000Z',
      },
      'sess-1',
    );

    tracker = markStreamFallbackSettled(tracker, 's-30');
    assert.equal(tracker.active?.settledFallback, true);

    const merged = mergeStreamingMessageIntoList([makeUserMessage()], tracker.active);
    assert.equal(merged.length, 2);
    assert.equal(merged[1]?.content, 'Đơn hàng đang giao trong hôm nay.');
    assert.equal(merged[1]?.isStreaming, false);
  });

  it('selects stageLabel from chat:typing/chat:stream and classifies AI vs Human Agent typing accurately', () => {
    assert.equal(
      resolveAiTypingStageLabel({ isHumanHandling: true, aiStageLabel: 'Đang tra cứu…' }),
      DEFAULT_HUMAN_SENDING_LABEL,
    );
    assert.equal(
      resolveAiTypingStageLabel({
        isHumanHandling: false,
        aiStageLabel: '  Đang tra cứu đơn hàng…  ',
        streamStageLabel: 'Đang soạn câu trả lời…',
      }),
      'Đang tra cứu đơn hàng…',
    );
    assert.equal(
      resolveAiTypingStageLabel({
        isHumanHandling: false,
        aiStageLabel: null,
        streamStageLabel: 'Đang phân tích tồn kho…',
      }),
      'Đang phân tích tồn kho…',
    );
    assert.equal(
      resolveAiTypingStageLabel({
        isHumanHandling: false,
        aiStageLabel: '   ',
        streamStageLabel: null,
      }),
      DEFAULT_AI_TYPING_LABEL,
    );

    assert.equal(
      classifyTypingEvent({ senderType: ChatSenderType.USER, stageLabel: null }, false),
      'ignore',
    );
    assert.equal(
      classifyTypingEvent(
        { senderType: ChatSenderType.AI_ASSISTANT, stageLabel: 'Đang kiểm tra kho…' },
        false,
      ),
      'ai',
    );
    assert.equal(
      classifyTypingEvent({ senderType: undefined, stageLabel: 'Đang suy luận…' }, false),
      'ai',
    );
    assert.equal(
      classifyTypingEvent({ senderType: ChatSenderType.HUMAN_AGENT, stageLabel: null }, true),
      'human_agent',
    );
  });

  it('enforces Storefront UI static guards (zero Math.random and zero setInterval in chat-stream-ui & drawer stream code)', () => {
    const helperSource = fs.readFileSync(path.join(THIS_DIR, 'chat-stream-ui.ts'), 'utf8');
    const drawerSource = fs.readFileSync(path.join(THIS_DIR, 'StorefrontChatDrawer.tsx'), 'utf8');
    assert.equal(/Math\.random\s*\(/.test(helperSource), false);
    assert.equal(/setInterval\s*\(/.test(helperSource), false);
    assert.equal(/Math\.random\s*\(/.test(drawerSource), false);
    assert.equal(drawerSource.includes('CHAT_SOCKET_EVENTS.STREAM'), true);
    assert.equal(drawerSource.includes('CHAT_STREAM_FALLBACK_TIMEOUT_MS'), true);
    assert.equal(
      drawerSource.includes('shouldRunPendingResponseWatchdogTick'),
      true,
    );
    assert.equal(
      drawerSource.includes('resolveChatFallbackSyncPlan'),
      true,
    );
    // Guarantee zero repeating setInterval HTTP polling for loadSessionDetail
    const setIntervalBlocks =
      drawerSource.match(/window\.setInterval\s*\([\s\S]{0,600}?\)/g) ?? [];
    for (const block of setIntervalBlocks) {
      assert.equal(
        block.includes('loadSessionDetail'),
        false,
        'StorefrontChatDrawer.tsx must NEVER poll loadSessionDetail inside window.setInterval',
      );
    }
  });

  it('eliminates periodic HTTP polling when Socket.io is LIVE and arms at most 1 single-shot 25_000 ms watchdog setTimeout per pending turn', () => {
    assert.equal(CHAT_PENDING_RESPONSE_WATCHDOG_MS, 25_000);
    assert.equal(CHAT_DISCONNECTED_RECOVERY_SYNC_MS, 25_000);

    // 1. isWaitingForPendingChatReply accurately detects pending customer turns vs idle threads
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: false,
        messages: [
          {
            id: 'stylist-welcome',
            senderType: ChatSenderType.AI_ASSISTANT,
            isWelcome: true,
          },
        ],
      }),
      false,
    );
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: false,
        messages: [
          makeUserMessage({ id: 'u-1' }),
          makeAiMessage({ id: 'ai-1' }),
        ],
      }),
      false,
    );
    // Latest non-welcome message is from USER -> awaiting initial reply
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: false,
        messages: [makeUserMessage({ id: 'u-pending' })],
      }),
      true,
    );
    // Closed session never arms pending reply watchdog
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: false,
        isClosed: true,
        messages: [makeUserMessage({ id: 'u-closed' })],
      }),
      false,
    );
    // sending / uploadingAttachment / aiTypingActive / incomplete stream -> true
    assert.equal(
      isWaitingForPendingChatReply({
        sending: true,
        uploadingAttachment: false,
        aiTypingActive: false,
      }),
      true,
    );
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: true,
        aiTypingActive: false,
      }),
      true,
    );
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: true,
      }),
      true,
    );
    assert.equal(
      isWaitingForPendingChatReply({
        sending: false,
        uploadingAttachment: false,
        aiTypingActive: false,
        hasActiveIncompleteStream: true,
      }),
      true,
    );

    // 2. Socket.io LIVE + idle (including escalated/agent-handling idle threads) -> ZERO polling, ZERO timers
    const liveIdlePlan = resolveChatFallbackSyncPlan({
      open: true,
      sessionId: 'sess-live-1',
      socketConnected: true,
      waitingForPendingReply: false,
      lastSocketPacketAgeMs: 90_000,
      visibilityState: 'visible',
    });
    assert.deepEqual(liveIdlePlan, {
      mode: 'none',
      delayMs: null,
      repeating: false,
      singleShot: false,
      shouldTriggerNow: false,
    });

    // 3. Socket.io LIVE + actively waiting for pending reply -> single-shot 25_000 ms watchdog ONLY
    const livePendingPlan = resolveChatFallbackSyncPlan({
      open: true,
      sessionId: 'sess-live-1',
      socketConnected: true,
      waitingForPendingReply: true,
      lastSocketPacketAgeMs: 0,
      visibilityState: 'visible',
    });
    assert.equal(livePendingPlan.mode, 'single_shot_watchdog');
    assert.equal(livePendingPlan.delayMs, 25_000);
    assert.equal(livePendingPlan.repeating, false);
    assert.equal(livePendingPlan.singleShot, true);
    assert.equal(livePendingPlan.shouldTriggerNow, false);

    // 4. Single-shot fires at 25_000 ms silence, then disarms (`watchdogAlreadyFiredForTurn: true`) so it NEVER repeats
    const duePlan = resolveChatFallbackSyncPlan({
      open: true,
      sessionId: 'sess-live-1',
      socketConnected: true,
      waitingForPendingReply: true,
      lastSocketPacketAgeMs: 25_500,
      visibilityState: 'visible',
    });
    assert.equal(duePlan.mode, 'single_shot_watchdog');
    assert.equal(duePlan.repeating, false);
    assert.equal(duePlan.singleShot, true);
    assert.equal(duePlan.shouldTriggerNow, true);

    const afterSingleShotFired = resolveChatFallbackSyncPlan({
      open: true,
      sessionId: 'sess-live-1',
      socketConnected: true,
      waitingForPendingReply: true,
      lastSocketPacketAgeMs: 50_000,
      visibilityState: 'visible',
      watchdogAlreadyFiredForTurn: true,
    });
    assert.deepEqual(afterSingleShotFired, {
      mode: 'none',
      delayMs: null,
      repeating: false,
      singleShot: false,
      shouldTriggerNow: false,
    });

    // 5. Socket.io genuinely disconnected (!socketConnected) while open & visible -> gentle >= 25_000 ms recovery sync
    const disconnectedVisiblePlan = resolveChatFallbackSyncPlan({
      open: true,
      sessionId: 'sess-offline-1',
      socketConnected: false,
      waitingForPendingReply: false,
      lastSocketPacketAgeMs: 30_000,
      visibilityState: 'visible',
    });
    assert.equal(disconnectedVisiblePlan.mode, 'disconnected_recovery');
    assert.ok(
      typeof disconnectedVisiblePlan.delayMs === 'number' &&
        disconnectedVisiblePlan.delayMs >= 25_000,
    );
    assert.equal(disconnectedVisiblePlan.repeating, true);
    assert.equal(disconnectedVisiblePlan.singleShot, false);

    // 6. Hidden tab, closed drawer, or missing sessionId -> pauses all fallback sync completely
    for (const pausedInput of [
      {
        open: true,
        sessionId: 'sess-1',
        socketConnected: false,
        waitingForPendingReply: true,
        visibilityState: 'hidden',
      },
      {
        open: false,
        sessionId: 'sess-1',
        socketConnected: false,
        waitingForPendingReply: true,
        visibilityState: 'visible',
      },
      {
        open: true,
        sessionId: null,
        socketConnected: true,
        waitingForPendingReply: true,
        visibilityState: 'visible',
      },
    ]) {
      assert.equal(resolveChatFallbackSyncPlan(pausedInput).mode, 'none');
    }
  });

  it('shields Storefront chat bubbles from raw SQL / PGlite errors and enforces 25s socket-aware watchdog', () => {
    assert.equal(CHAT_PENDING_RESPONSE_WATCHDOG_MS, 25_000);

    const rawSqlLeaks = [
      'error: could not open file "base/1/16811": No such file or directory',
      'PGlite Error: relfilenode 16811 missing in pg_catalog.pg_class',
      'ERROR: relation "chat_messages" does not exist',
      'PGlite WASM runtime panic while querying rag_documents',
    ];

    for (const leak of rawSqlLeaks) {
      assert.equal(isRawSqlOrPgliteErrorMessage(leak), true, leak);
      const sanitized = sanitizeStorefrontChatBubbleText(leak);
      assert.equal(sanitized, FRIENDLY_STOREFRONT_SQL_RETRY_COPY_VI);
      assert.equal(/base\/1\/|relfilenode|pg_catalog|relation "|pglite/i.test(sanitized), false);

      const formatted = formatStorefrontChatClientError(leak, {
        status: 500,
        code: 'INTERNAL_ERROR',
      });
      assert.equal(/base\/1\/|relfilenode|pg_catalog|relation "|pglite/i.test(formatted), false);
    }

    // Normal Vietnamese conversational answers pass through untouched
    const normalVi =
      'Áo sơ mi lụa tơ tằm Bảo Lộc nên giặt tay nhẹ với nước mát dưới 30°C để giữ độ bóng tự nhiên ạ.';
    assert.equal(isRawSqlOrPgliteErrorMessage(normalVi), false);
    assert.equal(sanitizeStorefrontChatBubbleText(normalVi), normalVi);

    // Socket-aware 25_000ms watchdog rules:
    // 1. Idle conversation -> never polls
    assert.equal(
      shouldRunPendingResponseWatchdogTick({
        socketConnected: true,
        isWaitingForReplyOrAgent: false,
        lastSocketPacketAtMs: 1_000,
        nowMs: 60_000,
        visibilityState: 'visible',
      }),
      false,
    );
    // 2. Socket LIVE + recent packet (< 25s) -> never polls via HTTP
    assert.equal(
      shouldRunPendingResponseWatchdogTick({
        socketConnected: true,
        isWaitingForReplyOrAgent: true,
        lastSocketPacketAtMs: 40_000,
        nowMs: 60_000,
        visibilityState: 'visible',
      }),
      false,
    );
    // 3. Socket LIVE + waiting for reply/agent + > 25s silence -> triggers single silent watchdog check
    assert.equal(
      shouldRunPendingResponseWatchdogTick({
        socketConnected: true,
        isWaitingForReplyOrAgent: true,
        lastSocketPacketAtMs: 10_000,
        nowMs: 36_000,
        visibilityState: 'visible',
      }),
      true,
    );
    // 4. Hidden tab -> pauses watchdog polling completely
    assert.equal(
      shouldRunPendingResponseWatchdogTick({
        socketConnected: false,
        isWaitingForReplyOrAgent: true,
        lastSocketPacketAtMs: 10_000,
        nowMs: 60_000,
        visibilityState: 'hidden',
      }),
      false,
    );
  });
});
