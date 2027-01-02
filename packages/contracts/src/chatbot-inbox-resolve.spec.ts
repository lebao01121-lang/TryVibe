import { describe, expect, it } from 'vitest';
import {
  ADMIN_ONLY_CHAT_SOCKET_EVENTS,
  ALL_ADMIN_CHATBOT_INBOX_TABS,
  ALL_CHAT_SOCKET_EVENTS,
  AdminChatbotInboxTab,
  AdminChatbotInboxTabSchema,
  AdminChatbotSessionsQuerySchema,
  AdminChatbotTabCountsSchema,
  CHAT_SOCKET_EVENTS,
  ChatAutoDispatchReason,
  ChatAutoDispatchReasonSchema,
  ChatBroadcastEventNameSchema,
  ChatChannel,
  ChatResolvedByRole,
  ChatResolvedByRoleSchema,
  ChatSessionAutoAssignedEventPayloadSchema,
  ChatSessionDispatchMode,
  ChatSessionDispatchModeSchema,
  ChatSessionDtoSchema,
  ChatSessionResolvedEventPayloadSchema,
  ChatSessionStatus,
  ChatSessionUnreadUpdatedEventPayloadSchema,
  ChatSocketEventNameSchema,
  ChatSocketEventPayloadSchemas,
  InternalAutoDispatchSessionRequestSchema,
  InternalAutoDispatchSessionResponseSchema,
  InternalChatRealtimeEventSchema,
  InternalStaffSocketPresenceRequestSchema,
  MarkChatSessionReadResponseSchema,
  ResolveChatSessionRequestSchema,
  ResolveChatSessionResponseSchema,
  type ChatSessionDTO,
} from './index';

describe('@atelier/contracts — CSKH 5-Tab Inbox, Unread Badges & Instant Resolve', () => {
  it('defines AdminChatbotInboxTab, ChatResolvedByRole & AdminChatbotTabCountsSchema', () => {
    expect(ALL_ADMIN_CHATBOT_INBOX_TABS).toEqual([
      'NEEDS_ACTION',
      'MINE',
      'WAITING_IMAGE',
      'COMPLETED',
      'ALL',
    ]);
    for (const tab of ALL_ADMIN_CHATBOT_INBOX_TABS) {
      expect(AdminChatbotInboxTabSchema.parse(tab)).toBe(tab);
    }
    expect(() => AdminChatbotInboxTabSchema.parse('INVALID_TAB')).toThrow();

    for (const role of Object.values(ChatResolvedByRole)) {
      expect(ChatResolvedByRoleSchema.parse(role)).toBe(role);
    }
    expect(() => ChatResolvedByRoleSchema.parse('CUSTOMER')).toThrow();

    const defaults = AdminChatbotTabCountsSchema.parse({});
    expect(defaults).toEqual({
      needsActionCount: 0,
      mineCount: 0,
      waitingImageCount: 0,
      completedCount: 0,
      totalUnreadMessages: 0,
    });

    const parsedCounts = AdminChatbotTabCountsSchema.parse({
      needsActionCount: 4,
      mineCount: 2,
      waitingImageCount: 1,
      completedCount: 19,
      totalUnreadMessages: 7,
    });
    expect(parsedCounts.needsActionCount).toBe(4);
    expect(parsedCounts.totalUnreadMessages).toBe(7);
    expect(() =>
      AdminChatbotTabCountsSchema.parse({ needsActionCount: -1 }),
    ).toThrow();
  });

  it('extends AdminChatbotSessionsQuerySchema with optional tab filter while keeping backward compatibility', () => {
    const legacy = AdminChatbotSessionsQuerySchema.parse({});
    expect(legacy.tab).toBeUndefined();
    expect(legacy.page).toBe(1);
    expect(legacy.pageSize).toBe(20);

    const withTab = AdminChatbotSessionsQuerySchema.parse({
      tab: AdminChatbotInboxTab.COMPLETED,
      page: '2',
      pageSize: '10',
    });
    expect(withTab.tab).toBe(AdminChatbotInboxTab.COMPLETED);
    expect(withTab.page).toBe(2);
    expect(withTab.pageSize).toBe(10);

    expect(() =>
      AdminChatbotSessionsQuerySchema.parse({ tab: 'UNKNOWN' }),
    ).toThrow();
  });

  it('extends ChatSessionDtoSchema with unread/resolve fields while remaining 100% backward-compatible', () => {
    // Legacy payload missing all new unread/resolve fields parses cleanly with safe defaults
    const legacyParsed = ChatSessionDtoSchema.parse({
      id: 'sess-legacy-1',
      sessionCode: 'CHAT-LEGACY-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:01:00.000Z',
    });
    expect(legacyParsed.unreadStaffCount).toBe(0);
    expect(legacyParsed.awaitingStaffReply).toBe(false);
    expect(legacyParsed.hasPendingManualReconciliation).toBe(false);
    expect(legacyParsed.resolvedAt).toBeUndefined();
    expect(legacyParsed.resolvedByUserId).toBeUndefined();
    expect(legacyParsed.resolvedByRole).toBeUndefined();

    // TypeScript backward compatibility: literal without new fields compiles
    const legacyTyped: ChatSessionDTO = {
      id: 'sess-legacy-2',
      sessionCode: 'CHAT-LEGACY-2',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.ACTIVE,
      aiMuted: false,
      ragHitCount: 0,
      ragMissCount: 0,
      csatUpCount: 0,
      csatDownCount: 0,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:01:00.000Z',
    };
    expect(legacyTyped.id).toBe('sess-legacy-2');

    // Enriched resolved payload parses all new fields
    const resolvedParsed = ChatSessionDtoSchema.parse({
      id: 'sess-resolved-1',
      sessionCode: 'CHAT-RES-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.RESOLVED,
      unreadStaffCount: 0,
      awaitingStaffReply: false,
      lastCustomerMessageAt: '2026-12-20T10:05:00.000Z',
      lastStaffReadAt: '2026-12-20T10:06:00.000Z',
      resolvedAt: '2026-12-20T10:10:00.000Z',
      closedAt: '2026-12-20T10:10:00.000Z',
      resolvedByUserId: 'usr-order-staff-1',
      resolvedByRole: ChatResolvedByRole.ORDER_STAFF,
      hasPendingManualReconciliation: false,
      createdAt: '2026-12-20T10:00:00.000Z',
      updatedAt: '2026-12-20T10:10:00.000Z',
    });
    expect(resolvedParsed.resolvedByRole).toBe(ChatResolvedByRole.ORDER_STAFF);
    expect(resolvedParsed.unreadStaffCount).toBe(0);
    expect(resolvedParsed.awaitingStaffReply).toBe(false);
    expect(resolvedParsed.hasPendingManualReconciliation).toBe(false);

    // Mark-read & resolve request/response schemas
    const markReadResp = MarkChatSessionReadResponseSchema.parse({
      session: {
        ...resolvedParsed,
        status: ChatSessionStatus.AGENT_HANDLING,
        unreadStaffCount: 0,
        awaitingStaffReply: true,
      },
      tabCounts: {
        needsActionCount: 2,
        mineCount: 1,
        waitingImageCount: 0,
        completedCount: 5,
        totalUnreadMessages: 3,
      },
    });
    expect(markReadResp.session.awaitingStaffReply).toBe(true);
    expect(markReadResp.tabCounts.totalUnreadMessages).toBe(3);

    expect(ResolveChatSessionRequestSchema.parse({}).reason).toBeUndefined();
    expect(
      ResolveChatSessionRequestSchema.parse({ reason: 'Đã đối soát hoàn tất' }).reason,
    ).toBe('Đã đối soát hoàn tất');

    const resolveResp = ResolveChatSessionResponseSchema.parse({
      session: resolvedParsed,
      tabCounts: {
        needsActionCount: 1,
        mineCount: 0,
        waitingImageCount: 0,
        completedCount: 6,
        totalUnreadMessages: 2,
      },
      resolvedAt: '2026-12-20T10:10:00.000Z',
      resolvedByUserId: 'usr-order-staff-1',
      resolvedByRole: ChatResolvedByRole.ORDER_STAFF,
    });
    expect(resolveResp.resolvedByRole).toBe(ChatResolvedByRole.ORDER_STAFF);
  });

  it('registers SESSION_UNREAD_UPDATED & SESSION_RESOLVED as admin-only while keeping ALL_CHAT_SOCKET_EVENTS length strictly 9', () => {
    expect(ALL_CHAT_SOCKET_EVENTS).toHaveLength(9);
    expect(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED).toBe(
      'chat:session_unread_updated',
    );
    expect(CHAT_SOCKET_EVENTS.SESSION_RESOLVED).toBe('chat:session_resolved');

    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(
      CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
    );
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(
      CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
    );
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(
      CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
    );
    expect(ALL_CHAT_SOCKET_EVENTS).not.toContain(
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
    );

    expect(ADMIN_ONLY_CHAT_SOCKET_EVENTS).toEqual([
      CHAT_SOCKET_EVENTS.INTERNAL_WHISPER,
      CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED,
      CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED,
    ]);

    expect(
      ChatSocketEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED),
    ).toBe('chat:session_auto_assigned');
    expect(
      ChatBroadcastEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED),
    ).toBe('chat:session_auto_assigned');
    expect(
      ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.SESSION_AUTO_ASSIGNED],
    ).toBe(ChatSessionAutoAssignedEventPayloadSchema);

    for (const mode of Object.values(ChatSessionDispatchMode)) {
      expect(ChatSessionDispatchModeSchema.parse(mode)).toBe(mode);
    }
    for (const reason of Object.values(ChatAutoDispatchReason)) {
      expect(ChatAutoDispatchReasonSchema.parse(reason)).toBe(reason);
    }

    const autoReq = InternalAutoDispatchSessionRequestSchema.parse({
      reason: ChatAutoDispatchReason.SIZE_EXCHANGE_RMA_CREATED,
      orderCode: 'TX-2026AD4E8F',
      rmaCode: 'RMA-20261221-0001',
      productName: 'Áo Sơ Mi Nam Oxford Non-Branded',
      fromSize: 'M',
      targetSize: 'L',
      summaryVi: 'Tự động phân công xử lý đổi size M -> L',
    });
    expect(autoReq.reason).toBe('SIZE_EXCHANGE_RMA_CREATED');

    const autoSession = ChatSessionDtoSchema.parse({
      id: 'sess-auto-1',
      sessionCode: 'CHAT-AUTO-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.AGENT_HANDLING,
      aiMuted: true,
      assignedAgentId: 'usr-order-staff-1',
      assignedAgentName: 'Trần Thu Hà',
      dispatchMode: ChatSessionDispatchMode.AUTO_ASSIGNED,
      autoAssignedAt: '2026-12-21T08:00:00.000Z',
      slaReassignCount: 0,
      unreadStaffCount: 1,
      awaitingStaffReply: true,
      createdAt: '2026-12-21T07:59:00.000Z',
      updatedAt: '2026-12-21T08:00:00.000Z',
    });
    const autoRes = InternalAutoDispatchSessionResponseSchema.parse({
      session: autoSession,
      autoAssigned: true,
      queuedForHuman: false,
      assignedAgentId: 'usr-order-staff-1',
      assignedAgentName: 'Trần Thu Hà',
      dispatchMode: ChatSessionDispatchMode.AUTO_ASSIGNED,
      whisperMessageId: 'msg-whisper-auto-1',
    });
    expect(autoRes.autoAssigned).toBe(true);
    expect(autoRes.dispatchMode).toBe('AUTO_ASSIGNED');

    const presenceReq = InternalStaffSocketPresenceRequestSchema.parse({
      staffUserId: 'usr-order-staff-1',
      staffDisplayName: 'Trần Thu Hà',
      staffRole: 'ORDER_STAFF',
      delta: 1,
      isAcceptingChats: true,
      maxConcurrentSessions: 5,
    });
    expect(presenceReq.delta).toBe(1);

    const autoPayload = ChatSessionAutoAssignedEventPayloadSchema.parse({
      sessionId: 'sess-auto-1',
      assignedAgentId: 'usr-order-staff-1',
      assignedAgentName: 'Trần Thu Hà',
      orderCode: 'TX-2026AD4E8F',
      rmaCode: 'RMA-20261221-0001',
      timestamp: '2026-12-21T08:00:00.000Z',
    });
    expect(autoPayload.dispatchMode).toBe('AUTO_ASSIGNED');
    expect(autoPayload.status).toBe('AGENT_HANDLING');
    expect(autoPayload.unreadStaffCount).toBe(1);

    expect(
      ChatSocketEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED),
    ).toBe('chat:session_unread_updated');
    expect(
      ChatSocketEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_RESOLVED),
    ).toBe('chat:session_resolved');
    expect(
      ChatBroadcastEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED),
    ).toBe('chat:session_unread_updated');
    expect(
      ChatBroadcastEventNameSchema.parse(CHAT_SOCKET_EVENTS.SESSION_RESOLVED),
    ).toBe('chat:session_resolved');

    expect(
      ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.SESSION_UNREAD_UPDATED],
    ).toBe(ChatSessionUnreadUpdatedEventPayloadSchema);
    expect(
      ChatSocketEventPayloadSchemas[CHAT_SOCKET_EVENTS.SESSION_RESOLVED],
    ).toBe(ChatSessionResolvedEventPayloadSchema);

    const unreadPayload = ChatSessionUnreadUpdatedEventPayloadSchema.parse({
      sessionId: 'sess-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.AGENT_HANDLING,
      unreadStaffCount: 3,
      awaitingStaffReply: true,
      lastMessagePreview: 'Shop ơi kiểm tra giúp em đơn với ạ',
      lastCustomerMessageAt: '2026-12-20T10:15:00.000Z',
      tabCounts: {
        needsActionCount: 2,
        mineCount: 1,
        waitingImageCount: 0,
        completedCount: 4,
        totalUnreadMessages: 5,
      },
      timestamp: '2026-12-20T10:15:00.000Z',
    });
    expect(unreadPayload.unreadStaffCount).toBe(3);

    const resolvedPayload = ChatSessionResolvedEventPayloadSchema.parse({
      sessionId: 'sess-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.RESOLVED,
      resolvedAt: '2026-12-20T10:20:00.000Z',
      resolvedByUserId: 'usr-admin-1',
      resolvedByRole: ChatResolvedByRole.SUPER_ADMIN,
      timestamp: '2026-12-20T10:20:00.000Z',
    });
    expect(resolvedPayload.unreadStaffCount).toBe(0);
    expect(resolvedPayload.awaitingStaffReply).toBe(false);
    expect(resolvedPayload.hasPendingManualReconciliation).toBe(false);

    const internalEvt = InternalChatRealtimeEventSchema.parse({
      event: CHAT_SOCKET_EVENTS.SESSION_RESOLVED,
      sessionId: 'sess-1',
      channel: ChatChannel.STOREFRONT,
      status: ChatSessionStatus.RESOLVED,
      notifyAdminQueue: true,
      payload: resolvedPayload,
    });
    expect(internalEvt.event).toBe('chat:session_resolved');
  });
});
