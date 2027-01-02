import { ChatSenderType } from '@atelier/contracts';
import type {
  NormalizedSocketChatEvent,
  UiChatMessage,
} from './storefront-chat-api';

/**
 * Grace window (ms) after a `chat:stream` event with `done === true` before the
 * temporary streaming bubble settles into a static AI bubble if the persisted
 * `chat:message` has not yet arrived. Driven by a single `setTimeout` (no polling).
 */
export const CHAT_STREAM_FALLBACK_TIMEOUT_MS = 8_000;

/**
 * Default typing label shown in the AI loading bubble before any stage update arrives.
 */
export const DEFAULT_AI_TYPING_LABEL = 'Đang soạn tin...';
export const DEFAULT_HUMAN_SENDING_LABEL = 'Đang gửi...';

const MAX_REMEMBERED_STALE_STREAM_IDS = 24;

export interface ParsedChatStreamChunk {
  sessionId: string;
  streamId: string;
  delta: string;
  accumulatedText: string;
  done: boolean;
  stageLabel: string | null | undefined;
  emittedAt: string | null;
}

export interface ActiveChatStreamState {
  sessionId: string;
  streamId: string;
  accumulatedText: string;
  done: boolean;
  stageLabel: string | null;
  startedAt: string;
  updatedAt: string;
  /**
   * True once `done === true` and `CHAT_STREAM_FALLBACK_TIMEOUT_MS` (8s) elapsed
   * without a persisted `chat:message`: the streamed text stays visible without
   * a live streaming cursor until reconciled by a real message.
   */
  settledFallback: boolean;
}

export interface ChatStreamTracker {
  active: ActiveChatStreamState | null;
  /** Stream IDs already superseded or replaced by a persisted AI message. */
  staleStreamIds: readonly string[];
}

export const INITIAL_CHAT_STREAM_TRACKER: ChatStreamTracker = {
  active: null,
  staleStreamIds: [],
};

export function normalizeStageLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : null;
}

export function buildStreamingMessageId(streamId: string): string {
  return `stream-ai-${streamId}`;
}

export function isStreamingPlaceholderMessage(msg: UiChatMessage): boolean {
  return Boolean(msg.isStreaming) || msg.id.startsWith('stream-ai-');
}

function appendStaleStreamId(
  existing: readonly string[],
  streamId: string,
): readonly string[] {
  if (!streamId || existing.includes(streamId)) {
    return existing;
  }
  const next = [...existing, streamId];
  if (next.length > MAX_REMEMBERED_STALE_STREAM_IDS) {
    return next.slice(next.length - MAX_REMEMBERED_STALE_STREAM_IDS);
  }
  return next;
}

/**
 * Extracts a validated `chat:stream` chunk from a normalized Socket.io chat event
 * (works for both flat `ChatStreamEventPayload` and wrapped BFF envelopes).
 */
export function parseChatStreamChunk(
  evt: NormalizedSocketChatEvent,
): ParsedChatStreamChunk | null {
  const sessionId = evt.sessionId?.trim() ?? '';
  const streamId = evt.streamId?.trim() ?? '';
  if (!sessionId || !streamId) {
    return null;
  }
  if (typeof evt.done !== 'boolean') {
    return null;
  }
  const delta = typeof evt.delta === 'string' ? evt.delta : '';
  const accumulatedText =
    typeof evt.accumulatedText === 'string' ? evt.accumulatedText : delta;
  const stageLabel =
    evt.stageLabel === undefined
      ? undefined
      : normalizeStageLabel(evt.stageLabel);

  return {
    sessionId,
    streamId,
    delta,
    accumulatedText,
    done: evt.done,
    stageLabel,
    emittedAt: evt.timestamp || null,
  };
}

/**
 * Applies an incoming `chat:stream` chunk to the immutable tracker state.
 * - Filters strictly by `activeSessionId`.
 * - Ignores stale/retired `streamId`s so late chunks never resurrect replaced bubbles.
 * - Guards against out-of-order text regression within the same `streamId`.
 */
export function applyChatStreamChunk(
  tracker: ChatStreamTracker,
  chunk: ParsedChatStreamChunk,
  activeSessionId: string | null,
  nowIso: string = new Date().toISOString(),
): ChatStreamTracker {
  if (!activeSessionId || chunk.sessionId !== activeSessionId) {
    return tracker;
  }
  if (tracker.staleStreamIds.includes(chunk.streamId)) {
    return tracker;
  }

  const timestamp = chunk.emittedAt ?? nowIso;
  const current = tracker.active;

  if (current && current.streamId === chunk.streamId) {
    if (current.done && !chunk.done) {
      // Ignore late out-of-order non-done packet after stream already completed.
      return tracker;
    }

    let nextText = chunk.accumulatedText;
    if (nextText.length < current.accumulatedText.length) {
      if (!chunk.done) {
        // Out-of-order earlier chunk for the same stream: keep longer accumulated text.
        return tracker;
      }
      // Final `done: true` with empty/shorter snapshot: preserve already accumulated text.
      nextText = current.accumulatedText;
    }

    const nextStageLabel =
      chunk.stageLabel !== undefined ? chunk.stageLabel : current.stageLabel;

    return {
      ...tracker,
      active: {
        ...current,
        accumulatedText: nextText,
        done: current.done || chunk.done,
        stageLabel: nextStageLabel,
        updatedAt: timestamp,
        settledFallback: current.settledFallback && chunk.done,
      },
    };
  }

  // Brand-new streamId (or switching to a newer stream): retire previous streamId if any.
  const nextStale = current
    ? appendStaleStreamId(tracker.staleStreamIds, current.streamId)
    : tracker.staleStreamIds;

  return {
    active: {
      sessionId: chunk.sessionId,
      streamId: chunk.streamId,
      accumulatedText: chunk.accumulatedText,
      done: chunk.done,
      stageLabel: chunk.stageLabel ?? null,
      startedAt: timestamp,
      updatedAt: timestamp,
      settledFallback: false,
    },
    staleStreamIds: nextStale,
  };
}

/**
 * Reconciles (clears & retires) the active streaming bubble as soon as a persisted
 * AI assistant message arrives via Socket.io `chat:message` or HTTP `sendMessage`.
 */
export function reconcileStreamOnPersistedMessage(
  tracker: ChatStreamTracker,
  message: UiChatMessage | null | undefined,
): ChatStreamTracker {
  if (!tracker.active || !message) {
    return tracker;
  }
  if (
    message.senderType !== ChatSenderType.AI_ASSISTANT ||
    message.isWelcome ||
    message.isError ||
    message.isOptimistic ||
    message.isStreaming
  ) {
    return tracker;
  }
  if (message.sessionId && message.sessionId !== tracker.active.sessionId) {
    return tracker;
  }
  return {
    active: null,
    staleStreamIds: appendStaleStreamId(
      tracker.staleStreamIds,
      tracker.active.streamId,
    ),
  };
}

/**
 * Invoked when the 8-second post-`done` grace timer expires without receiving
 * a persisted `chat:message`: keeps the streamed text visible as a settled bubble.
 */
export function markStreamFallbackSettled(
  tracker: ChatStreamTracker,
  streamId: string,
): ChatStreamTracker {
  if (
    !tracker.active ||
    tracker.active.streamId !== streamId ||
    !tracker.active.done ||
    tracker.active.settledFallback
  ) {
    return tracker;
  }
  return {
    ...tracker,
    active: {
      ...tracker.active,
      settledFallback: true,
    },
  };
}

/**
 * Retires any currently active stream (e.g., when switching sessions or clearing).
 */
export function resetChatStreamTracker(): ChatStreamTracker {
  return INITIAL_CHAT_STREAM_TRACKER;
}

/**
 * Merges the temporary AI streaming bubble onto the persisted message list without
 * mutating `messages` and without ever duplicating an already-persisted AI reply.
 */
export function mergeStreamingMessageIntoList(
  messages: readonly UiChatMessage[],
  activeStream: ActiveChatStreamState | null,
): UiChatMessage[] {
  if (!activeStream || activeStream.accumulatedText.trim().length === 0) {
    return messages as UiChatMessage[];
  }

  const streamText = activeStream.accumulatedText.trim();
  const streamStartMs = Date.parse(activeStream.startedAt);

  // Deduplication guard: if a persisted AI reply with identical text is already at/near the tail,
  // suppress the temporary streaming bubble immediately.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const candidate = messages[i];
    if (
      candidate.senderType === ChatSenderType.AI_ASSISTANT &&
      !candidate.isWelcome &&
      !candidate.isError &&
      !candidate.isOptimistic &&
      !candidate.isStreaming
    ) {
      const sameContent = candidate.content.trim() === streamText;
      const candidateMs = Date.parse(candidate.createdAt);
      const isRecent =
        !Number.isFinite(streamStartMs) ||
        !Number.isFinite(candidateMs) ||
        candidateMs >= streamStartMs - 10_000;
      if (sameContent && (isRecent || i === messages.length - 1)) {
        return messages as UiChatMessage[];
      }
      // Only check against the latest AI message (anything older is from an earlier turn).
      break;
    }
  }

  const streamBubble: UiChatMessage = {
    id: buildStreamingMessageId(activeStream.streamId),
    sessionId: activeStream.sessionId,
    senderType: ChatSenderType.AI_ASSISTANT,
    content: activeStream.accumulatedText,
    createdAt: activeStream.startedAt,
    isOptimistic: true,
    isStreaming: !activeStream.settledFallback,
  };

  return [...messages, streamBubble];
}

/**
 * Selects the human-readable status label for the AI loading indicator bubble.
 * Priority: human handling → explicit `chat:typing` / `chat:stream` stageLabel → default.
 */
export function resolveAiTypingStageLabel(params: {
  isHumanHandling: boolean;
  aiStageLabel?: string | null;
  streamStageLabel?: string | null;
}): string {
  if (params.isHumanHandling) {
    return DEFAULT_HUMAN_SENDING_LABEL;
  }
  const fromTyping = normalizeStageLabel(params.aiStageLabel);
  if (fromTyping) {
    return fromTyping;
  }
  const fromStream = normalizeStageLabel(params.streamStageLabel);
  if (fromStream) {
    return fromStream;
  }
  return DEFAULT_AI_TYPING_LABEL;
}

export type ClassifiedTypingTarget = 'ignore' | 'ai' | 'human_agent';

/**
 * Classifies an incoming `chat:typing` socket event so AI pipeline stage updates
 * update the AI status indicator instead of showing the green Human Agent headset badge.
 */
export function classifyTypingEvent(
  evt: Pick<NormalizedSocketChatEvent, 'senderType' | 'stageLabel'>,
  isHumanHandling: boolean,
): ClassifiedTypingTarget {
  if (evt.senderType === ChatSenderType.USER) {
    return 'ignore';
  }
  if (evt.senderType === ChatSenderType.HUMAN_AGENT) {
    return 'human_agent';
  }
  if (
    evt.senderType === ChatSenderType.AI_ASSISTANT ||
    (normalizeStageLabel(evt.stageLabel) !== null && !isHumanHandling)
  ) {
    return 'ai';
  }
  return 'human_agent';
}
