import { describe, expect, it } from 'vitest';
import {
  ALL_CHAT_SOCKET_EVENTS,
  CHAT_SOCKET_EVENTS,
  ChatBroadcastEventNameSchema,
  ChatSocketEventNameSchema,
  ChatSocketEventPayloadSchemas,
  ChatStreamEventPayloadSchema,
  ChatTypingEventPayloadSchema,
  InternalChatRealtimeEventSchema,
  type ChatStreamEventPayload,
} from './chatbot-sessions';

describe('packages/contracts — chat:stream realtime token streaming contract', () => {
  it('registers chat:stream as socket + broadcast event with its payload schema (backward compatible)', () => {
    expect(CHAT_SOCKET_EVENTS.STREAM).toBe('chat:stream');
    expect(ALL_CHAT_SOCKET_EVENTS).toContain('chat:stream');
    // Legacy events keep their original order & values
    expect(ALL_CHAT_SOCKET_EVENTS.slice(0, 8)).toEqual([
      'chat:subscribe',
      'chat:message',
      'chat:typing',
      'chat:handover:requested',
      'chat:handover:taken',
      'chat:handover:released',
      'chat:session:closed',
      'chat:sla:warning',
    ]);
    expect(ChatSocketEventNameSchema.parse('chat:stream')).toBe('chat:stream');
    expect(ChatBroadcastEventNameSchema.parse('chat:stream')).toBe('chat:stream');
    expect(ChatBroadcastEventNameSchema.safeParse('chat:subscribe').success).toBe(false);
    expect(ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.STREAM]).toBe(
      ChatStreamEventPayloadSchema,
    );

    const internal = InternalChatRealtimeEventSchema.parse({
      event: CHAT_SOCKET_EVENTS.STREAM,
      sessionId: 'sess-stream-1',
      payload: { streamId: 'stm-1', delta: 'Chào', accumulatedText: 'Chào', done: false },
    });
    expect(internal.event).toBe('chat:stream');
  });

  it('parses partial & final stream chunks and rejects invalid payloads', () => {
    const partial: ChatStreamEventPayload = ChatStreamEventPayloadSchema.parse({
      sessionId: 'sess-stream-1',
      streamId: 'stm-1',
      delta: 'Đơn ',
      accumulatedText: 'Đơn ',
      done: false,
      stageLabel: 'Đang tra cứu đơn hàng…',
      emittedAt: '2026-12-19T07:00:00.000Z',
    });
    expect(partial.done).toBe(false);
    expect(partial.stageLabel).toBe('Đang tra cứu đơn hàng…');

    const final = ChatStreamEventPayloadSchema.parse({
      sessionId: 'sess-stream-1',
      streamId: 'stm-1',
      delta: '',
      accumulatedText: 'Đơn hàng của chị đang được giao.',
      done: true,
      stageLabel: null,
    });
    expect(final.done).toBe(true);
    expect(final.stageLabel).toBeNull();
    expect(final.emittedAt).toBeUndefined();

    expect(
      ChatStreamEventPayloadSchema.safeParse({
        sessionId: '',
        streamId: 'stm-1',
        delta: 'x',
        accumulatedText: 'x',
        done: false,
      }).success,
    ).toBe(false);
    expect(
      ChatStreamEventPayloadSchema.safeParse({
        sessionId: 'sess-stream-1',
        streamId: 'stm-1',
        delta: 'x',
        accumulatedText: 'x',
      }).success,
    ).toBe(false);
    expect(
      ChatStreamEventPayloadSchema.safeParse({
        sessionId: 'sess-stream-1',
        streamId: 'stm-1',
        delta: 'x',
        accumulatedText: 'x',
        done: false,
        stageLabel: 'x'.repeat(121),
      }).success,
    ).toBe(false);
  });

  it('accepts optional stageLabel on chat:typing while keeping legacy payloads valid', () => {
    const legacy = ChatTypingEventPayloadSchema.parse({ sessionId: 'sess-1', isTyping: true });
    expect(legacy.stageLabel).toBeUndefined();

    const staged = ChatTypingEventPayloadSchema.parse({
      sessionId: 'sess-1',
      isTyping: true,
      stageLabel: 'Đang kiểm tra vận đơn…',
    });
    expect(staged.stageLabel).toBe('Đang kiểm tra vận đơn…');
    expect(
      ChatTypingEventPayloadSchema.parse({ sessionId: 'sess-1', isTyping: false, stageLabel: null })
        .stageLabel,
    ).toBeNull();
    expect(
      ChatTypingEventPayloadSchema.safeParse({
        sessionId: 'sess-1',
        isTyping: true,
        stageLabel: 'y'.repeat(121),
      }).success,
    ).toBe(false);
  });
});
