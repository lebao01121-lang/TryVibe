import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  ChatMessageVisibility,
  ChatProofViewLevel,
  ChatSenderType,
  ChatSessionStatus,
  WhisperIntentMode,
  WhisperPolicyCheckStatus,
  WhisperReturnEligibilityHint,
  type ChatSessionDetailDto,
  type CustomerOrderMentionItem,
} from '@atelier/contracts';
import {
  applyWhisperFieldsToSessionDetail,
  normalizeChatMessage,
  normalizeMentionableOrdersResponse,
  normalizeWhisperAiAssistResponse,
  normalizeWhisperAssistMetadata,
  normalizeWhisperIntentMode,
} from '@/lib/admin-chatbot-api';
import { buildWhisperPopoverItems } from './WhisperMentionPopover';
import {
  WHISPER_AI_MENTION_HANDLE,
  WHISPER_QUICK_PROMPTS,
  applyWhisperPopoverSelection,
  buildPublicReplyDraftFromWhisper,
  detectActiveAtTrigger,
  detectWhisperComposerMode,
  extractMentionedOrderCodes,
  filterMentionableOrders,
  filterWhisperQuickPrompts,
  formatWhisperLoyaltyTierVi,
  formatWhisperOrderStatusVi,
  formatWhisperPaymentStatusVi,
  formatWhisperPolicyRuleCodeVi,
  formatWhisperRmaStatusVi,
  getWhisperIntentDisplayMeta,
  getWhisperPolicyStatusMeta,
  getWhisperReturnEligibilityBadgeMeta,
  insertMentionIntoDraft,
  isWhisperMentionText,
  matchesAiAssistantOption,
  resolveComposerEnterAction,
} from './whisper-mention-helpers';

describe('whisper-mention-helpers — In-Thread @TryVibe AI Whisper Assist & @-Autocomplete', () => {
  describe('detectWhisperComposerMode (typo-tolerant anti-misroute)', () => {
    it('recognizes @tryvibe, @tryvibe ai, @tryvbie, @tryvib, @ai, @troly regardless of case', () => {
      const whisperDrafts = [
        '@tryv',
        '@TryV',
        '@tryvi',
        '@tryv kiểm tra xem có đơn hàng ko',
        '@tryvibe',
        '@TryVibe AI kiểm tra đơn #ORD-2026-001',
        '@TRYVIBE AI',
        '@tryvbie kiểm tra đổi trả giúp mình',
        '@tryvib đơn này còn hạn không',
        '@tryvie đổi size L',
        '@ai kiểm tra tồn kho size M',
        '@AI #ORD-20260410-001',
        '@troly đối soát biên lai đơn này',
        '@trợ lý kiểm tra giúp đơn hàng',
        '   @tryvibe ai #ORD-2026-009',
        'Kiểm tra giúp mình @TryVibe AI #ORD-2026-009',
      ];

      for (const draft of whisperDrafts) {
        assert.equal(
          detectWhisperComposerMode(draft, false),
          true,
          `Expected whisper mode for draft: "${draft}"`,
        );
        assert.equal(isWhisperMentionText(draft), true);
      }
    });

    it('stays in whisper mode when forceWhisperMode is true even on plain text or empty draft', () => {
      assert.equal(detectWhisperComposerMode('', true), true);
      assert.equal(
        detectWhisperComposerMode(
          'Kiểm tra tồn kho size L đơn #ORD-2026-001',
          true,
        ),
        true,
      );
    });

    it('does NOT trigger whisper mode on normal customer replies or email addresses', () => {
      const publicDrafts = [
        '',
        '   ',
        'Chào chị Lan, TryVibe Fashion Store xác nhận đơn #ORD-2026-001 đủ điều kiện đổi trả ạ.',
        'Chị vui lòng gửi ảnh qua email cskh@tryvibe.vn hoặc support@ai.com giúp shop nhé.',
        'Liên hệ support@tryv.vn hoặc @tryv.vn khi cần hỗ trợ.',
        'Đơn hàng ORD-2026-001 đang được giao bởi đối tác vận chuyển.',
      ];

      for (const draft of publicDrafts) {
        assert.equal(
          detectWhisperComposerMode(draft, false),
          false,
          `Did not expect whisper mode for public reply: "${draft}"`,
        );
      }
    });
  });

  describe('detectActiveAtTrigger (@-Autocomplete popover trigger)', () => {
    it('opens at start of input, after whitespace, or after newline and extracts query', () => {
      assert.deepEqual(detectActiveAtTrigger('@', 1), {
        startIndex: 0,
        endIndex: 1,
        query: '',
      });
      assert.deepEqual(detectActiveAtTrigger('@try', 4), {
        startIndex: 0,
        endIndex: 4,
        query: 'try',
      });
      assert.deepEqual(detectActiveAtTrigger('@TryVibe AI @ORD-2026', 21), {
        startIndex: 12,
        endIndex: 21,
        query: 'ORD-2026',
      });
      assert.deepEqual(detectActiveAtTrigger('Dòng 1\n@BL-2026', 15), {
        startIndex: 7,
        endIndex: 15,
        query: 'BL-2026',
      });
    });

    it('closes once whitespace follows the mention and ignores email addresses', () => {
      assert.equal(detectActiveAtTrigger('@TryVibe AI ', 12), null);
      assert.equal(
        detectActiveAtTrigger('@TryVibe AI kiểm tra đơn này', 28),
        null,
      );
      assert.equal(detectActiveAtTrigger('cskh@tryvibe.vn', 12), null);
      assert.equal(detectActiveAtTrigger('khong co mention', 10), null);
    });
  });

  describe('insertMentionIntoDraft & applyWhisperPopoverSelection', () => {
    it('replaces active @ trigger cleanly with single-space separation', () => {
      const r1 = insertMentionIntoDraft('@tr', 3, WHISPER_AI_MENTION_HANDLE);
      assert.equal(r1.nextText, '@TryVibe AI ');
      assert.equal(r1.nextCursorPos, '@TryVibe AI '.length);

      const r2 = insertMentionIntoDraft(
        '@TryVibe AI @2026 kiểm tra giúp',
        17,
        '#ORD-2026-001',
      );
      assert.equal(r2.nextText, '@TryVibe AI #ORD-2026-001 kiểm tra giúp');
      assert.equal(r2.nextCursorPos, '@TryVibe AI #ORD-2026-001 '.length);
    });

    it('inserts at cursor cleanly when no active @ trigger exists', () => {
      const res = insertMentionIntoDraft(
        'Kiểm tra tồn kho',
        0,
        WHISPER_AI_MENTION_HANDLE,
      );
      assert.equal(res.nextText, '@TryVibe AI Kiểm tra tồn kho');
      assert.equal(res.nextCursorPos, '@TryVibe AI '.length);
    });

    it('auto-prefixes @TryVibe AI when picking an order or 1-tap prompt and avoids duplication', () => {
      const pickOrderFresh = applyWhisperPopoverSelection('@ORD', 4, {
        kind: 'order',
        orderCode: 'ORD-2026-0088',
      });
      assert.equal(pickOrderFresh.nextText, '@TryVibe AI #ORD-2026-0088 ');
      assert.equal(pickOrderFresh.shouldLockWhisperMode, true);
      assert.equal(
        detectWhisperComposerMode(pickOrderFresh.nextText, false),
        true,
      );

      const pickSecondOrder = applyWhisperPopoverSelection(
        '@TryVibe AI @0099',
        17,
        {
          kind: 'order',
          orderCode: '#ORD-2026-0099',
        },
      );
      assert.equal(pickSecondOrder.nextText, '@TryVibe AI #ORD-2026-0099 ');

      const pickPrompt = applyWhisperPopoverSelection('@', 1, {
        kind: 'quick_prompt',
        prompt: WHISPER_QUICK_PROMPTS[0]!.prompt,
        activeOrderCode: 'ORD-2026-0088',
      });
      assert.equal(
        pickPrompt.nextText,
        '@TryVibe AI #ORD-2026-0088 Kiểm tra điều kiện đổi trả đơn này ',
      );
      assert.equal(pickPrompt.shouldLockWhisperMode, true);
    });

    it('does not duplicate @TryVibe AI when clicking AI option on an already-whispered draft', () => {
      const res = applyWhisperPopoverSelection(
        '@TryVibe AI kiểm tra @try',
        25,
        { kind: 'ai' },
      );
      assert.equal(res.nextText, '@TryVibe AI kiểm tra ');
      assert.equal(res.shouldLockWhisperMode, true);
    });
  });

  describe('extractMentionedOrderCodes', () => {
    it('extracts unique canonical #ORD-... and ORD-... codes in first-seen order', () => {
      const codes = extractMentionedOrderCodes(
        '@TryVibe AI đối soát #ORD-2026-001234, ord-2026-001234 và ORD-20260410-A1B2 (kèm ORD20269999).',
      );
      assert.deepEqual(codes, [
        'ORD-2026-001234',
        'ORD-20260410-A1B2',
        'ORD20269999',
      ]);
    });

    it('ignores plain words containing ord', () => {
      assert.deepEqual(
        extractMentionedOrderCodes('Kiểm tra order record ordinary word-123'),
        [],
      );
    });
  });

  describe('buildPublicReplyDraftFromWhisper (switching cleanly to public customer reply)', () => {
    it('exits whisper mode cleanly and strips any accidental leading @TryVibe AI prefix', () => {
      const clean = buildPublicReplyDraftFromWhisper(
        'Chào chị Lan, TryVibe Fashion Store đã kiểm tra đơn #ORD-2026-001 còn trong hạn đổi trả 7 ngày ạ.',
      );
      assert.equal(clean.forceWhisperMode, false);
      assert.equal(
        clean.replyText,
        'Chào chị Lan, TryVibe Fashion Store đã kiểm tra đơn #ORD-2026-001 còn trong hạn đổi trả 7 ngày ạ.',
      );
      assert.equal(
        detectWhisperComposerMode(clean.replyText, clean.forceWhisperMode),
        false,
      );

      const stripped = buildPublicReplyDraftFromWhisper(
        '@TryVibe AI: Dạ đơn #ORD-2026-001 của mình vẫn đủ điều kiện đổi sang size L ạ.',
      );
      assert.equal(stripped.forceWhisperMode, false);
      assert.equal(
        stripped.replyText,
        'Dạ đơn #ORD-2026-001 của mình vẫn đủ điều kiện đổi sang size L ạ.',
      );
      assert.equal(
        detectWhisperComposerMode(stripped.replyText, stripped.forceWhisperMode),
        false,
      );
    });
  });

  describe('Popover filtering, flat item ordering & badge helpers', () => {
    const sampleOrders: CustomerOrderMentionItem[] = [
      {
        orderCode: 'ORD-2026-009876',
        status: 'SHIPPING',
        createdAt: '2026-04-12T08:00:00Z',
        deliveredAt: null,
        daysSinceDelivery: null,
        totalVnd: 1_890_000,
        itemCount: 1,
        primaryItemName: 'Quần Jeans Nam Slim Fit Đen',
        receiptNumber: null,
        returnEligibleHint: WhisperReturnEligibilityHint.NOT_DELIVERED,
        isSessionActiveOrder: false,
      },
      {
        orderCode: 'ORD-2026-001234',
        status: 'DELIVERED',
        createdAt: '2026-04-08T08:00:00Z',
        deliveredAt: '2026-04-10T08:00:00Z',
        daysSinceDelivery: 3,
        totalVnd: 2_850_000,
        itemCount: 2,
        primaryItemName: 'Áo Blazer Linen Kem',
        receiptNumber: 'BL-2026-000101',
        returnEligibleHint: WhisperReturnEligibilityHint.IN_WINDOW,
        isSessionActiveOrder: true,
      },
    ];

    it('builds 3-section popover list with active session order highlighted first', () => {
      const items = buildWhisperPopoverItems({
        query: '',
        orders: sampleOrders,
        activeOrderCode: 'ORD-2026-001234',
      });
      assert.equal(items[0]?.section, 'ai');
      assert.equal(items[1]?.section, 'orders');
      if (items[1]?.section === 'orders') {
        assert.equal(items[1].order.orderCode, 'ORD-2026-001234');
        assert.equal(items[1].order.isSessionActiveOrder, true);
      }
      const promptItems = items.filter((i) => i.section === 'prompts');
      assert.equal(promptItems.length, 3);
    });

    it('filters orders by order code, receipt number, or accent-insensitive product name while keeping orders visible for @try', () => {
      assert.equal(filterMentionableOrders(sampleOrders, '').length, 2);
      assert.equal(filterMentionableOrders(sampleOrders, 'try').length, 2);
      assert.deepEqual(
        filterMentionableOrders(sampleOrders, '009876').map((o) => o.orderCode),
        ['ORD-2026-009876'],
      );
      assert.deepEqual(
        filterMentionableOrders(sampleOrders, 'BL-2026-000101').map(
          (o) => o.orderCode,
        ),
        ['ORD-2026-001234'],
      );
      assert.deepEqual(
        filterMentionableOrders(sampleOrders, 'blazer').map((o) => o.orderCode),
        ['ORD-2026-001234'],
      );
    });

    it('matches AI assistant option and quick prompts cleanly without tech-term exposure', () => {
      assert.equal(matchesAiAssistantOption(''), true);
      assert.equal(matchesAiAssistantOption('tryvibe'), true);
      assert.equal(matchesAiAssistantOption('ai'), true);
      assert.equal(matchesAiAssistantOption('ORD-2026'), false);

      assert.equal(
        filterWhisperQuickPrompts(WHISPER_QUICK_PROMPTS, 'ton kho').length,
        1,
      );
      assert.equal(
        filterWhisperQuickPrompts(WHISPER_QUICK_PROMPTS, '').length,
        3,
      );

      const forbiddenTechTerms = [
        'qwen',
        'ollama',
        'local ai',
        'mcp',
        'rag',
        'hnsw',
        'ai_muted',
        'postgresql',
      ];
      for (const opt of WHISPER_QUICK_PROMPTS) {
        const lower =
          `${opt.label} ${opt.prompt} ${opt.description}`.toLowerCase();
        for (const term of forbiddenTechTerms) {
          assert.equal(
            lower.includes(term),
            false,
            `Quick prompt must not expose internal term "${term}"`,
          );
        }
      }
    });

    it('returns friendly Vietnamese badge labels for return hints and policy statuses', () => {
      assert.equal(
        getWhisperReturnEligibilityBadgeMeta('IN_WINDOW').label,
        'Còn hạn đổi trả',
      );
      assert.equal(
        getWhisperReturnEligibilityBadgeMeta('EXPIRED').label,
        'Quá hạn',
      );
      assert.equal(
        getWhisperReturnEligibilityBadgeMeta('NOT_DELIVERED').label,
        'Chưa giao',
      );
      assert.equal(getWhisperPolicyStatusMeta('ELIGIBLE').tone, 'emerald');
      assert.equal(getWhisperPolicyStatusMeta('INELIGIBLE').tone, 'rose');
      assert.equal(
        getWhisperPolicyStatusMeta('NEEDS_MANUAL_REVIEW').tone,
        'amber',
      );
    });
  });

  describe('Admin Whisper API normalizers (visibility & whisperMetadata preservation)', () => {
    it('preserves visibility and whisperMetadata in normalizeChatMessage & normalizeWhisperAiAssistResponse', () => {
      const normalized = normalizeWhisperAiAssistResponse(
        {
          sessionId: 'sess-101',
          sessionStatus: ChatSessionStatus.AGENT_HANDLING,
          aiMuted: true,
          aiMutedPreserved: true,
          promptMessage: {
            id: 'msg-p1',
            sessionId: 'sess-101',
            seqNo: 5,
            senderType: ChatSenderType.HUMAN_AGENT,
            senderName: 'Nhân viên CSKH',
            visibility: ChatMessageVisibility.INTERNAL_WHISPER,
            contentRedacted:
              '@TryVibe AI kiểm tra đổi size L cho #ORD-2026-001234',
            createdAt: '2026-04-13T10:00:00Z',
          },
          whisperMessage: {
            id: 'msg-w1',
            sessionId: 'sess-101',
            seqNo: 6,
            senderType: ChatSenderType.AI_ASSISTANT,
            visibility: ChatMessageVisibility.INTERNAL_WHISPER,
            contentRedacted: 'Đơn còn hạn đổi trả 3/7 ngày, size L còn 4 cái.',
            whisper_metadata_jsonb: {
              internal_analysis_vi:
                'Đơn giao cách đây 3 ngày, đủ điều kiện đổi sang size L.',
              order_snapshot_card: {
                order_code: 'ORD-2026-001234',
                order_status: 'DELIVERED',
                payment_status: 'PAID',
                total_vnd: 2_850_000,
                days_since_delivery: 3,
                receipt_number: 'BL-2026-000101',
                customer_phone: '090****345',
              },
              policy_check_result: {
                status: WhisperPolicyCheckStatus.ELIGIBLE,
                days_since_delivery: 3,
                return_window_days: 7,
                summary_vi: 'Đủ điều kiện đổi size trong khung 7 ngày.',
                reasons_vi: ['Đã giao 3 ngày (≤ 7 ngày)', 'Không phải Flash Sale'],
                matched_rule_codes: ['RULE_RETURN_EXCHANGE_POLICY'],
              },
              stock_availability_items: [
                {
                  sku_code: 'TV-BLZ-KEM-L',
                  product_name: 'Áo Blazer Linen Kem',
                  color_name: 'Kem',
                  size_code: 'L',
                  available_qty: 4,
                  in_stock: true,
                  is_requested_target: true,
                },
              ],
              suggested_customer_reply_vi:
                'Chào chị ạ, TryVibe Fashion Store đã kiểm tra đơn #ORD-2026-001234 vẫn còn trong hạn đổi trả và size L hiện còn hàng ạ.',
              citations: [
                {
                  sourceId: 'RULE_RETURN_EXCHANGE_POLICY',
                  title: 'Chính sách Đổi Trả TryVibe',
                  snippet: 'Hỗ trợ đổi size trong 7 ngày kể từ ngày giao.',
                  score: 0.96,
                },
              ],
              ai_muted_preserved: true,
              mentioned_order_codes: ['ORD-2026-001234'],
              visibility_level: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
            },
            createdAt: '2026-04-13T10:00:01Z',
          },
        },
        'sess-101',
      );

      assert.ok(normalized);
      assert.equal(
        normalized.promptMessage.visibility,
        ChatMessageVisibility.INTERNAL_WHISPER,
      );
      assert.equal(
        normalized.whisperMessage.visibility,
        ChatMessageVisibility.INTERNAL_WHISPER,
      );
      assert.equal(normalized.aiMutedPreserved, true);
      assert.equal(normalized.aiMuted, true);
      assert.equal(
        normalized.metadata.policyCheckResult?.status,
        WhisperPolicyCheckStatus.ELIGIBLE,
      );
      assert.equal(normalized.metadata.stockAvailabilityItems.length, 1);
      assert.equal(
        normalized.metadata.stockAvailabilityItems[0]?.availableQty,
        4,
      );
      assert.equal(
        normalized.metadata.orderSnapshotCard?.customerPhone,
        '090****345',
      );

      const publicMsg = normalizeChatMessage({
        id: 'msg-pub-1',
        sessionId: 'sess-101',
        seqNo: 1,
        senderType: ChatSenderType.USER,
        contentRedacted: 'Shop ơi cho em đổi size',
        createdAt: '2026-04-13T09:55:00Z',
      });
      assert.equal(publicMsg?.visibility, ChatMessageVisibility.PUBLIC);
      assert.equal(publicMsg?.whisperMetadata, null);

      const hydrated = applyWhisperFieldsToSessionDetail(
        {
          session: { id: 'sess-101' },
          messages: [
            {
              ...normalized.whisperMessage,
              visibility: undefined,
              whisperMetadata: undefined,
            },
          ],
          toolTraces: [],
          handoverEvents: [],
          feedbackAnnotations: [],
        } as unknown as ChatSessionDetailDto,
        {
          messages: [
            {
              id: 'msg-w1',
              visibility: ChatMessageVisibility.INTERNAL_WHISPER,
              whisperMetadata: normalized.metadata,
            },
          ],
        },
      );
      assert.equal(
        hydrated.messages[0]?.visibility,
        ChatMessageVisibility.INTERNAL_WHISPER,
      );
      assert.equal(
        hydrated.messages[0]?.whisperMetadata?.policyCheckResult?.status,
        WhisperPolicyCheckStatus.ELIGIBLE,
      );

      const mentionRes = normalizeMentionableOrdersResponse(
        {
          sessionId: 'sess-101',
          orders: [
            {
              order_code: 'ORD-2026-001234',
              status: 'DELIVERED',
              total_vnd: 2_850_000,
              item_count: 2,
              primary_item_name: 'Áo Blazer Linen Kem',
              receipt_number: 'BL-2026-000101',
              return_eligible_hint: 'IN_WINDOW',
              is_session_active_order: true,
            },
          ],
        },
        'sess-101',
      );
      assert.equal(mentionRes.orders.length, 1);
      assert.equal(mentionRes.activeOrderCode, 'ORD-2026-001234');
      assert.equal(mentionRes.quickPrompts.length, 3);
    });
  });

  describe('Stage 4 UI static guardrails (verify:ui, pagination-and-tables & zero-tech-leak)', () => {
    const readFile = (rel: string) =>
      fs.readFileSync(path.resolve(process.cwd(), 'src', rel), 'utf8');

    it('contains zero Math.random(), zero forbidden brand/tech strings in visible UI, and wraps stock table with overflow-x-auto + PaginationBar', () => {
      const popoverSrc = readFile(
        'components/tabs/chatbot/WhisperMentionPopover.tsx',
      );
      const cardSrc = readFile(
        'components/tabs/chatbot/WhisperAssistMessageCard.tsx',
      );
      const helperSrc = readFile(
        'components/tabs/chatbot/whisper-mention-helpers.ts',
      );

      for (const [name, src] of [
        ['WhisperMentionPopover.tsx', popoverSrc],
        ['WhisperAssistMessageCard.tsx', cardSrc],
        ['whisper-mention-helpers.ts', helperSrc],
      ] as const) {
        assert.equal(
          src.includes('Math.random('),
          false,
          `${name} must not call Math.random()`,
        );
        assert.equal(
          src.includes('setInterval('),
          false,
          `${name} must not call setInterval()`,
        );
        for (const forbidden of [
          'qwen',
          'Ollama',
          'Local AI',
          'HNSW',
          'PostgreSQL',
          'ai_muted',
        ]) {
          assert.equal(
            src.toLowerCase().includes(forbidden.toLowerCase()),
            false,
            `${name} must not expose internal term "${forbidden}"`,
          );
        }
      }

      assert.ok(cardSrc.includes('overflow-x-auto'));
      assert.ok(cardSrc.includes('whitespace-nowrap'));
      assert.ok(cardSrc.includes('tabular-nums'));
      assert.ok(cardSrc.includes('PaginationBar'));
      assert.ok(cardSrc.includes('🔒 NỘI BỘ · TryVibe AI Tham Mưu'));
      assert.ok(cardSrc.includes('↳ Đưa vào ô trả lời khách'));
      assert.ok(cardSrc.includes('whisper-customer-orders-table-'));
      assert.ok(cardSrc.includes('whisper-direct-answer-'));
      assert.ok(cardSrc.includes('↗ Mở đơn'));

      const inspectorSrc = readFile(
        'components/tabs/chatbot/ChatbotTranscriptInspector.tsx',
      );
      assert.ok(inspectorSrc.includes('resolveComposerEnterAction'));
      assert.ok(inspectorSrc.includes('Enter gửi · Shift+Enter xuống dòng'));
      assert.ok(inspectorSrc.includes('isComposing'));

      const sessionsTabSrc = readFile('components/tabs/ChatbotSessionsTab.tsx');
      assert.ok(sessionsTabSrc.includes('onSendWhisperAi={handleSendWhisperAi}'));
    });
  });

  describe('Composer Enter vs Shift+Enter keyboard submit logic', () => {
    it('selects highlighted popover item on Enter when popover is open and ignores IME composition', () => {
      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isComposing: false,
          isPopoverOpen: true,
          popoverItemCount: 3,
          hasNonEmptyDraft: true,
        }),
        'select_popover_item',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isComposing: true,
          isPopoverOpen: true,
          popoverItemCount: 3,
          hasNonEmptyDraft: true,
        }),
        'noop',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isComposing: false,
          isPopoverOpen: true,
          popoverItemCount: 0,
          hasNonEmptyDraft: true,
        }),
        'noop',
      );
    });

    it('submits immediately on plain Enter when popover is closed, inserts newline on Shift+Enter, and ignores IME / empty / busy', () => {
      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isComposing: false,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
          isBusy: false,
        }),
        'submit',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: true,
          isComposing: false,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
          isBusy: false,
        }),
        'newline',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isComposing: true,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
        }),
        'noop',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          keyCode: 229,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
        }),
        'noop',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isPopoverOpen: false,
          hasNonEmptyDraft: false,
        }),
        'noop',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'Enter',
          shiftKey: false,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
          isBusy: true,
        }),
        'noop',
      );

      assert.equal(
        resolveComposerEnterAction({
          key: 'a',
          shiftKey: false,
          isPopoverOpen: false,
          hasNonEmptyDraft: true,
        }),
        'noop',
      );
    });
  });

  describe('Whisper v2 intentMode & customerOrders normalization + contextual card headers', () => {
    it('normalizes ORDER_LOOKUP with customerOrders & total count (snake_case & camelCase)', () => {
      assert.equal(
        normalizeWhisperIntentMode('order_lookup'),
        WhisperIntentMode.ORDER_LOOKUP,
      );
      assert.equal(
        normalizeWhisperIntentMode('CONVERSATION_ASSIST'),
        WhisperIntentMode.CONVERSATION_ASSIST,
      );
      assert.equal(
        normalizeWhisperIntentMode('GENERAL_QA'),
        WhisperIntentMode.GENERAL_QA,
      );
      assert.equal(
        normalizeWhisperIntentMode('POLICY_RETURN_CHECK'),
        WhisperIntentMode.POLICY_RETURN_CHECK,
      );
      assert.equal(normalizeWhisperIntentMode('UNKNOWN_MODE'), undefined);

      const meta = normalizeWhisperAssistMetadata({
        intent_mode: 'ORDER_LOOKUP',
        internal_analysis_vi:
          'Khách hàng hiện có 2 đơn hàng gần nhất trên hệ thống TryVibe.',
        customer_order_total_count: 2,
        customer_orders: [
          {
            order_code: 'ORD-2026-005501',
            status: 'DELIVERED',
            created_at: '2026-04-10T09:00:00Z',
            delivered_at: '2026-04-12T14:00:00Z',
            days_since_delivery: 2,
            total_vnd: 1_950_000,
            item_count: 2,
            primary_item_name: 'Áo Polo Pique Nam Kem',
            receipt_number: 'BL-2026-005501',
            return_eligible_hint: 'IN_WINDOW',
            is_session_active_order: true,
          },
          {
            order_code: 'ORD-2026-004120',
            status: 'SHIPPING',
            created_at: '2026-04-14T10:30:00Z',
            total_vnd: 890_000,
            item_count: 1,
            primary_item_name: 'Áo Sơ Mi Linen Trắng',
            receipt_number: null,
            return_eligible_hint: 'NOT_DELIVERED',
            is_session_active_order: false,
          },
        ],
        policy_check_result: {
          status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
          return_window_days: 7,
          summary_vi: 'Không áp dụng cho tra cứu danh sách đơn.',
          reasons_vi: [],
          matched_rule_codes: [],
        },
        suggested_customer_reply_vi:
          'Dạ TryVibe Fashion Store ghi nhận mình đang có 2 đơn hàng #ORD-2026-005501 và #ORD-2026-004120 ạ.',
      });

      assert.ok(meta);
      assert.equal(meta.intentMode, WhisperIntentMode.ORDER_LOOKUP);
      assert.equal(meta.customerOrderTotalCount, 2);
      assert.equal(meta.customerOrders?.length, 2);
      assert.equal(meta.customerOrders?.[0]?.orderCode, 'ORD-2026-005501');
      assert.equal(meta.customerOrders?.[0]?.receiptNumber, 'BL-2026-005501');
      assert.equal(meta.customerOrders?.[1]?.orderCode, 'ORD-2026-004120');

      const display = getWhisperIntentDisplayMeta({
        intentMode: meta.intentMode,
        hasOrderSnapshot: Boolean(meta.orderSnapshotCard),
        hasPolicyCheck: Boolean(meta.policyCheckResult),
        policyStatus: meta.policyCheckResult?.status,
      });
      assert.equal(
        display.headerLabel,
        'KẾT QUẢ TRA CỨU ĐƠN HÀNG KHÁCH ĐANG CHAT',
      );
      assert.equal(display.showReturnPolicyPill, false);
    });

    it('normalizes CONVERSATION_ASSIST & GENERAL_QA and hides misleading return-policy badge while preserving POLICY_RETURN_CHECK badge', () => {
      const convMeta = normalizeWhisperAssistMetadata({
        intentMode: WhisperIntentMode.CONVERSATION_ASSIST,
        internalAnalysisVi:
          'Khách đang hỏi tiến độ giao hàng và muốn xác nhận lại mã đơn mới đặt sáng nay.',
        customerOrders: [],
        customerOrderTotalCount: 0,
        policyCheckResult: {
          status: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
          daysSinceDelivery: null,
          returnWindowDays: 7,
          summaryVi: 'Tóm tắt hội thoại.',
          reasonsVi: [],
          matchedRuleCodes: [],
        },
        suggestedCustomerReplyVi:
          'Dạ em đã xem lại nội dung trao đổi, chị cho em xin số điện thoại đặt hàng để kiểm tra ngay ạ.',
      });
      assert.ok(convMeta);
      assert.equal(convMeta.intentMode, WhisperIntentMode.CONVERSATION_ASSIST);
      assert.deepEqual(convMeta.customerOrders, []);
      assert.equal(convMeta.customerOrderTotalCount, 0);

      const convDisplay = getWhisperIntentDisplayMeta({
        intentMode: convMeta.intentMode,
        hasOrderSnapshot: false,
        hasPolicyCheck: true,
        policyStatus: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      });
      assert.equal(convDisplay.headerLabel, 'PHÂN TÍCH NGỮ CẢNH HỘI THOẠI');
      assert.equal(convDisplay.showReturnPolicyPill, false);

      const qaDisplay = getWhisperIntentDisplayMeta({
        intentMode: WhisperIntentMode.GENERAL_QA,
        hasOrderSnapshot: false,
        hasPolicyCheck: true,
        policyStatus: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
      });
      assert.equal(qaDisplay.headerLabel, 'TRA CỨU CHÍNH SÁCH TRYVIBE');
      assert.equal(qaDisplay.showReturnPolicyPill, false);

      const policyDisplay = getWhisperIntentDisplayMeta({
        intentMode: WhisperIntentMode.POLICY_RETURN_CHECK,
        hasOrderSnapshot: true,
        hasPolicyCheck: true,
        policyStatus: WhisperPolicyCheckStatus.ELIGIBLE,
      });
      assert.equal(
        policyDisplay.headerLabel,
        'ĐỐI CHIẾU ĐƠN HÀNG & CHÍNH SÁCH TRYVIBE',
      );
      assert.equal(policyDisplay.showReturnPolicyPill, true);

      // Legacy cards without intentMode
      assert.equal(
        getWhisperIntentDisplayMeta({
          intentMode: undefined,
          hasOrderSnapshot: true,
          hasPolicyCheck: true,
          policyStatus: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
        }).showReturnPolicyPill,
        true,
      );
      assert.equal(
        getWhisperIntentDisplayMeta({
          intentMode: undefined,
          hasOrderSnapshot: false,
          hasPolicyCheck: true,
          policyStatus: WhisperPolicyCheckStatus.NEEDS_MANUAL_REVIEW,
        }).showReturnPolicyPill,
        false,
      );

      assert.equal(formatWhisperOrderStatusVi('DELIVERED'), 'Đã giao');
      assert.equal(formatWhisperOrderStatusVi('PENDING'), 'Chờ xác nhận');
      assert.equal(formatWhisperPaymentStatusVi('PAID'), 'Đã thanh toán');
      assert.equal(formatWhisperLoyaltyTierVi('GOLD'), 'Hạng Vàng');
      assert.equal(formatWhisperRmaStatusVi('EXCHANGE_RESERVED'), 'Đã giữ hàng đổi');
      assert.equal(
        formatWhisperPolicyRuleCodeVi('RULE_RETURN_EXCHANGE_POLICY'),
        'Quy định đổi trả 7–14 ngày',
      );
      assert.equal(
        formatWhisperPolicyRuleCodeVi('RULE_UNKNOWN_INTERNAL_CODE'),
        'Quy định đối chiếu nội bộ',
      );
    });
  });

  describe('Dev Service Worker localhost /_next/static/* bypass & auto-heal guardrails', () => {
    function runSwInSandbox(
      swCode: string,
      originUrl: string,
    ): Record<string, unknown> {
      const loc = new URL(originUrl);
      const sandbox: Record<string, unknown> = {
        URL,
        Response,
        fetch: async () => new Response('ok'),
        caches: {
          open: async () => ({
            addAll: async () => undefined,
            add: async () => undefined,
            match: async () => undefined,
            put: async () => undefined,
          }),
          keys: async () => [],
          delete: async () => true,
          match: async () => undefined,
        },
        clients: {
          matchAll: async () => [],
          openWindow: async () => null,
        },
        self: {
          location: loc,
          skipWaiting: async () => undefined,
          clients: { claim: async () => undefined },
          registration: { showNotification: async () => undefined },
          addEventListener: () => undefined,
        },
      };
      vm.createContext(sandbox);
      vm.runInContext(swCode, sandbox);
      return sandbox;
    }

    it('Admin Portal sw.js bumps to v2 and bypasses /_next/static/* on localhost/127.0.0.1/::1/*.localhost while preserving production & security invariants', () => {
      const adminSwPath = path.resolve(process.cwd(), 'public', 'sw.js');
      const adminSwCode = fs.readFileSync(adminSwPath, 'utf8');
      assert.ok(adminSwCode.includes("`${CACHE_PREFIX}v2`"));

      const makeReq = (
        url: string,
        opts?: { method?: string; mode?: string; destination?: string; auth?: boolean },
      ) => ({
        url,
        method: opts?.method ?? 'GET',
        mode: opts?.mode ?? 'no-cors',
        destination: opts?.destination ?? 'script',
        headers: {
          has: (name: string) =>
            Boolean(opts?.auth) && name.toLowerCase() === 'authorization',
        },
      });

      for (const devOrigin of [
        'http://localhost:3001',
        'http://127.0.0.1:3001',
        'http://admin.localhost:3001',
        'http://[::1]:3001',
      ]) {
        const ctx = runSwInSandbox(
          `${adminSwCode}\nthis.__exports = { CACHE_NAME, isLocalDevHost, isCacheableStaticRequest };`,
          devOrigin,
        );
        const exp = ctx.__exports as {
          CACHE_NAME: string;
          isLocalDevHost: (h: string) => boolean;
          isCacheableStaticRequest: (r: unknown) => boolean;
        };
        assert.equal(exp.CACHE_NAME, 'tryvibe-admin-static-v2');
        assert.equal(
          exp.isCacheableStaticRequest(
            makeReq(`${devOrigin}/_next/static/chunks/ChatbotSessionsTab.js`),
          ),
          false,
          `Admin SW must bypass /_next/static/* on ${devOrigin}`,
        );
        assert.equal(
          exp.isCacheableStaticRequest(makeReq(`${devOrigin}/icons/icon-192.png`)),
          true,
        );
      }

      // Production HTTPS origin still caches immutable /_next/static/* while blocking /api, /bff, /socket.io, auth & navigations
      const prodOrigin = 'https://admin.tryvibe.vn';
      const prodCtx = runSwInSandbox(
        `${adminSwCode}\nthis.__exports = { isCacheableStaticRequest };`,
        prodOrigin,
      );
      const prodExp = prodCtx.__exports as {
        isCacheableStaticRequest: (r: unknown) => boolean;
      };
      assert.equal(
        prodExp.isCacheableStaticRequest(
          makeReq(`${prodOrigin}/_next/static/chunks/app.js`),
        ),
        true,
      );
      assert.equal(
        prodExp.isCacheableStaticRequest(
          makeReq(`${prodOrigin}/api/v1/admin/chatbot/sessions`),
        ),
        false,
      );
      assert.equal(
        prodExp.isCacheableStaticRequest(
          makeReq(`${prodOrigin}/_next/static/chunks/app.js`, { auth: true }),
        ),
        false,
      );
      assert.equal(
        prodExp.isCacheableStaticRequest(
          makeReq(`${prodOrigin}/`, { mode: 'navigate', destination: 'document' }),
        ),
        false,
      );
    });

    it('Storefront sw.js bumps to v2 and bypasses /_next/static/* on local dev hosts while preserving security & offline invariants', () => {
      const sfSwPath = path.resolve(
        process.cwd(),
        '..',
        'storefront',
        'public',
        'sw.js',
      );
      const sfSwCode = fs.readFileSync(sfSwPath, 'utf8');
      assert.ok(sfSwCode.includes("'tryvibe-sf-static-v2'"));

      for (const devOrigin of [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        'http://shop.localhost:3000',
        'http://[::1]:3000',
      ]) {
        const ctx = runSwInSandbox(
          `${sfSwCode}\nthis.__exports = { STATIC_CACHE, isStaticAssetPath, isBypassPath };`,
          devOrigin,
        );
        const exp = ctx.__exports as {
          STATIC_CACHE: string;
          isStaticAssetPath: (p: string) => boolean;
          isBypassPath: (p: string) => boolean;
        };
        assert.equal(exp.STATIC_CACHE, 'tryvibe-sf-static-v2');
        assert.equal(
          exp.isStaticAssetPath('/_next/static/chunks/main.js'),
          false,
          `Storefront SW must bypass /_next/static/* on ${devOrigin}`,
        );
        assert.equal(exp.isStaticAssetPath('/icons/icon-192.png'), true);
        assert.equal(exp.isBypassPath('/bff/v1/storefront/cart'), true);
        assert.equal(exp.isBypassPath('/tai-khoan'), true);
      }

      const prodCtx = runSwInSandbox(
        `${sfSwCode}\nthis.__exports = { isStaticAssetPath };`,
        'https://tryvibe.vn',
      );
      const prodExp = prodCtx.__exports as {
        isStaticAssetPath: (p: string) => boolean;
      };
      assert.equal(prodExp.isStaticAssetPath('/_next/static/chunks/main.js'), true);
    });

    it('AdminPwaRegister & PwaRuntimeProvider actively unregister dev Service Workers and purge static caches', () => {
      const adminRegSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src', 'components', 'pwa', 'AdminPwaRegister.tsx'),
        'utf8',
      );
      assert.ok(adminRegSrc.includes('getRegistrations()'));
      assert.ok(adminRegSrc.includes('.unregister()'));
      assert.ok(adminRegSrc.includes('tryvibe-admin-static-'));
      assert.ok(adminRegSrc.includes("process.env.NODE_ENV !== 'production'"));

      const sfProvSrc = fs.readFileSync(
        path.resolve(
          process.cwd(),
          '..',
          'storefront',
          'src',
          'components',
          'pwa',
          'PwaRuntimeProvider.tsx',
        ),
        'utf8',
      );
      assert.ok(sfProvSrc.includes('getRegistrations()'));
      assert.ok(sfProvSrc.includes('.unregister()'));
      assert.ok(sfProvSrc.includes('tryvibe-sf-static-'));
      assert.ok(sfProvSrc.includes("process.env.NODE_ENV !== 'production'"));
    });
  });

  describe('filterMentionableOrders — Guest @Phone / @Email / @Name & BFF-masked phone resilience', () => {
    it('matches customerName, email, and preserves server-returned ?q= phone matches even when customerPhone is BFF-masked', () => {
      const orders = [
        {
          orderId: 'ord-guest-1',
          orderCode: 'ORD-20261227-8801',
          status: 'DELIVERED',
          totalAmountVnd: 890_000,
          createdAt: '2026-12-26T08:00:00.000Z',
          customerName: 'Nguyễn Minh Châu',
          customerPhone: '090***4567',
          customerEmail: 'chau.nguyen@gmail.com',
          itemsSummary: 'Đầm Lụa Tơ Tằm (Đen · Size M) ×1',
        } as unknown as CustomerOrderMentionItem,
      ];

      // Full unmasked phone typed by agent must NOT discard BFF-masked server match
      assert.equal(filterMentionableOrders(orders, '0901234567').length, 1);
      // Prefix / suffix phone fragments match masked digits
      assert.equal(filterMentionableOrders(orders, '090').length, 1);
      assert.equal(filterMentionableOrders(orders, '4567').length, 1);
      // Customer name & email match cleanly
      assert.equal(filterMentionableOrders(orders, 'Minh Châu').length, 1);
      assert.equal(filterMentionableOrders(orders, 'chau.nguyen@gmail.com').length, 1);
    });
  });
});
