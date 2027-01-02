import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUDIT_MODULE_FILTER_PILLS,
  formatAuditActorLabelVi,
  formatAuditFieldKeyVi,
  formatAuditFieldValueVi,
  formatAuditResourceLabelVi,
  formatNotificationTemplateVi,
  translateAuditLogEntryVi,
} from '../audit-log-labels-vi';

const REAL_PG16_AUDIT_ACTIONS = [
  'ADMIN_AI_PROPOSAL_REJECTED',
  'ADMIN_CASHFLOW_VOUCHER_CREATED',
  'ADMIN_CASHFLOW_VOUCHER_DELETED',
  'ADMIN_MEDIA_ASSET_DELETED',
  'ADMIN_MIRROR_EXTERNAL_ORDER',
  'ADMIN_OMNICHANNEL_SANDBOX_SIMULATE',
  'ADMIN_ORDER_SHIPMENTS_SPLIT',
  'ADMIN_RECEIPT_EMAIL_RESENT',
  'ADMIN_USER_2FA_RESET',
  'ADMIN_USER_CREATED',
  'ADMIN_VIEW_UNREDACTED_ORDER_PROOF',
  'AUTH_OAUTH_ADMIN_EXCEPTION_LOGIN',
  'AUTH_OAUTH_LOGIN',
  'AUTH_OAUTH_REGISTER',
  'CHATBOT_COMPENSATION_EXECUTED',
  'CHATBOT_HUMAN_REPLY_SENT',
  'CHATBOT_INTERNAL_WHISPER_AI',
  'CHATBOT_SESSION_CLOSED',
  'CHATBOT_SESSION_FLAGGED_ABUSE',
  'CHATBOT_SESSION_RESOLVED',
  'CHATBOT_SESSION_TAKEOVER',
  'CHAT_ABUSE_FRAUD_COOLDOWN',
  'CHAT_ABUSE_LEGITIMACY_COOLDOWN',
  'CHAT_DISPUTE_DOSSIER_EXPORTED',
  'COPILOT_HITL_REJECTED',
  'FORCE_DELETE_ACTIVE_ASSET',
  'INVENTORY_TRANSFER_ORDER_APPROVED',
  'INVENTORY_TRANSFER_ORDER_CREATED',
  'INVENTORY_TRANSFER_ORDER_DISPATCHED',
  'INVENTORY_TRANSFER_ORDER_RECEIVED',
  'MFA_EMAIL_OTP_VERIFIED',
  'MFA_TOTP_VERIFIED',
  'O2O_ORDER_CARD_SANDBOX_PREVIEWED',
  'ORDER_DELIVERED',
  'ORDER_PACKED',
  'ORDER_SHIPPED',
  'PASSWORD_RESET_COMPLETED',
  'PASSWORD_RESET_REQUESTED',
  'POS_VIP_CUSTOMER_LOOKUP',
  'PO_DRAFT_CREATED',
  'PO_SUBMITTED',
  'PROCUREMENT_INTERNAL_STATEMENT_GENERATED',
  'PROCUREMENT_PO_CREATED',
  'PROCUREMENT_QUICK_DIRECT_GRN_CREATED',
  'SUPPLIER_PORTAL_TOKEN_ISSUED',
  'SUPPLIER_PORTAL_TOKEN_REVOKED',
  'SUPPLIER_PROPOSAL_APPROVED',
  'SUPPLIER_PROPOSAL_REJECTED',
  'SUPPLIER_PROPOSAL_DELETED',
  'SUPPLIER_PROPOSAL_CREATED_ADMIN',
  'TOKEN_REUSE_DETECTED',
  'TRYON_QUOTA_BONUS_GRANTED',
  'USER_2FA_RESET',
  'USER_CREATED',
  'USER_REGISTERED',
  'USER_ROLES_UPDATED',
  'OMNICHANNEL_CONNECTOR_UPDATED',
  'OMNICHANNEL_CONNECTORS_CONFIG_UPDATED',
  'OMNICHANNEL_OAUTH_CONNECTED',
  'OMNICHANNEL_TOKEN_AUTO_REFRESHED',
  'OMNICHANNEL_CONNECTOR_LIVE_PROBE',
  'MARKETPLACE_ORDERS_SYNCED',
  'OMNICHANNEL_MARKETPLACE_ORDERS_SYNCED',
  'KOL_KPI_CONTRACT_CREATED',
  'ADMIN_KOL_KPI_CONTRACT_CREATED',
  'KOL_KPI_CONTRACT_UPDATED',
  'ADMIN_KOL_KPI_CONTRACT_UPDATED',
  'KOL_KPI_CONTRACTS_RECONCILED',
  'KOL_PORTAL_TOKEN_ISSUED',
  'ADMIN_KOL_PORTAL_TOKEN_ISSUED',
  'KOL_PORTAL_TOKEN_REVOKED',
  'ADMIN_KOL_PORTAL_TOKEN_REVOKED',
  'KOL_CREATOR_OAUTH_CONNECTED',
  'KOL_VIEW_RULE_CREATED',
  'ADMIN_KOL_VIEW_RULE_CREATED',
  'KOL_VIEW_RULE_UPDATED',
  'ADMIN_KOL_VIEW_RULE_UPDATED',
  'KOL_VIDEO_SUBMITTED',
  'ADMIN_KOL_VIDEO_RECORDED',
  'KOL_VIDEO_REVIEWED',
  'ADMIN_KOL_VIDEO_REVIEWED',
  'KOL_SETTLEMENT_APPROVED',
  'KOL_SETTLEMENT_PAID',
] as const;

const REAL_PG16_RESOURCE_TYPES = [
  'CASHFLOW_VOUCHER',
  'CHAT_DISPUTE_DOSSIER',
  'CHAT_SESSION',
  'OMNICHANNEL_ORDER_CARD',
  'OMNICHANNEL_WEBHOOK_SANDBOX',
  'admin_ai_proposal',
  'auth_session',
  'chat_session',
  'chat_tool_trace',
  'goods_receipt',
  'loyalty_wallet',
  'media_asset',
  'order',
  'payment_receipt',
  'purchase_order',
  'supplier_invoice',
  'supplier_portal_tokens',
  'supplier_product_proposals',
  'tryon_quota',
  'two_factor_auth',
  'user',
  'warehouse_transfer_order',
  'OMNICHANNEL_LIVE_CONNECTORS',
  'kol_product_kpi_contract',
  'kol_portal_token',
  'kol_view_reward_rule',
  'kol_video_submission',
  'kol_payout_settlement',
  'catalog_channel_listing',
] as const;

const REAL_NOTIFICATION_TEMPLATES = [
  'B2B_PO_SUBMITTED_VI',
  'MKT_POST_DELIVERY_REVIEW_VI',
  'MKT_VIP_WINBACK_VI',
  'ORDER_CONFIRMED_VI',
  'ORDER_PACKED_PHOTO_VI',
  'RECEIPT_ISSUED_VI',
  'ORDER_CONFIRMED',
  'RMA_APPROVED',
] as const;

describe('Audit Log Beginner-Friendly Vietnamese Translation Dictionary', () => {
  it('translates all 54+ real PostgreSQL 16 actions into natural Vietnamese with 0 UPPER_SNAKE_CASE leaks', () => {
    assert.ok(REAL_PG16_AUDIT_ACTIONS.length >= 54);
    assert.equal(AUDIT_MODULE_FILTER_PILLS.length, 6);

    for (const action of REAL_PG16_AUDIT_ACTIONS) {
      const translated = translateAuditLogEntryVi({
        action,
        resourceType: 'order',
      });
      assert.ok(
        translated.titleVi.length >= 10,
        `Action ${action} translated too short: "${translated.titleVi}"`,
      );
      assert.equal(
        /[A-Z0-9]+_[A-Z0-9]+/.test(translated.titleVi),
        false,
        `Action ${action} leaked UPPER_SNAKE_CASE in "${translated.titleVi}"`,
      );
      assert.equal(
        /[a-z0-9]+_[a-z0-9]+/.test(translated.titleVi),
        false,
        `Action ${action} leaked snake_case in "${translated.titleVi}"`,
      );
      assert.ok(translated.moduleLabelVi.length > 5);
    }
  });

  it('translates all 22 real PostgreSQL 16 resource_type values and notification templates cleanly', () => {
    for (const resType of REAL_PG16_RESOURCE_TYPES) {
      const label = formatAuditResourceLabelVi(resType);
      assert.ok(label.length >= 5);
      assert.equal(
        label.includes('_'),
        false,
        `Resource ${resType} leaked underscore in "${label}"`,
      );
    }

    for (const tpl of REAL_NOTIFICATION_TEMPLATES) {
      const label = formatNotificationTemplateVi(tpl);
      assert.ok(label.length >= 10);
      assert.equal(
        label.includes('_'),
        false,
        `Template ${tpl} leaked underscore in "${label}"`,
      );
    }
  });

  it('humanizes unknown future action/resource/field codes into clean Vietnamese without underscores', () => {
    const unknown = translateAuditLogEntryVi({
      action: 'ADMIN_FUTURE_SUPPLIER_ORDER_APPROVED',
      resourceType: 'future_warehouse_stock_item',
    });
    assert.equal(unknown.titleVi.includes('_'), false);
    assert.equal(unknown.resourceLabelVi.includes('_'), false);
    assert.equal(unknown.moduleCategory, 'WAREHOUSE_SUPPLIER');

    assert.equal(
      formatAuditFieldKeyVi('unknownCustomFieldCode').includes('_'),
      false,
    );
    assert.equal(
      formatAuditActorLabelVi({ actorType: 'SYSTEM', actorEmail: null })
        .primaryVi,
      'Hệ thống tự động',
    );
  });

  it('formats diff field keys distinctly (0 generic duplicate "Thông tin chi tiết") and translates roles, statuses, ISO timestamps, and VND amounts', () => {
    assert.equal(formatAuditFieldKeyVi('resolvedAt'), 'Thời điểm hoàn tất');
    assert.equal(formatAuditFieldKeyVi('resolvedByRole'), 'Vai trò người xử lý');
    assert.equal(formatAuditFieldKeyVi('resolvedByUserId'), 'Mã tài khoản xử lý');
    assert.equal(formatAuditFieldKeyVi('compensationVnd'), 'Mức hỗ trợ đền bù');
    assert.equal(formatAuditFieldKeyVi('escalated'), 'Chuyển cấp quản lý');
    assert.equal(formatAuditFieldKeyVi('tokenPrefix'), 'Mã đầu liên kết');
    assert.equal(formatAuditFieldKeyVi('tokenId'), 'Mã định danh liên kết');
    assert.equal(formatAuditFieldKeyVi('orderCode'), 'Mã đơn hàng');
    assert.equal(formatAuditFieldKeyVi('poNumber'), 'Mã đơn đặt xưởng');
    assert.equal(formatAuditFieldKeyVi('grnNumber'), 'Mã phiếu nhập kho');
    assert.equal(formatAuditFieldKeyVi('proposalCode'), 'Mã đề xuất mẫu');
    assert.equal(
      formatAuditFieldKeyVi('persistedInVault'),
      'Đã mã hóa lưu vào Két sắt bảo mật',
    );
    assert.equal(
      formatAuditFieldKeyVi('kpiBonusVnd'),
      'Tiền thưởng đạt mốc KPI sản lượng',
    );
    assert.equal(
      formatAuditFieldKeyVi('viewBonusVnd'),
      'Tiền thưởng lượt xem video hashtag',
    );
    assert.equal(
      formatAuditFieldValueVi('LIVE_API', 'mode'),
      'Đã kết nối trực tuyến',
    );
    assert.equal(
      formatAuditFieldValueVi('ANOMALY_REVIEW', 'payoutStatus'),
      'Cảnh báo lượt xem bất thường chờ duyệt tay',
    );

    // Distinct fallback labels on unmapped camelCase keys
    const fbA = formatAuditFieldKeyVi('customDeliverySlotA');
    const fbB = formatAuditFieldKeyVi('customBatchSequenceB');
    assert.notEqual(fbA, 'Thông tin chi tiết');
    assert.notEqual(fbB, 'Thông tin chi tiết');
    assert.notEqual(fbA, fbB);

    // Value translations: Role, Status, ISO-8601 timestamp, VND amount, UUID shortening
    assert.equal(
      formatAuditFieldValueVi('SUPER_ADMIN', 'resolvedByRole'),
      'Quản trị cao nhất',
    );
    assert.equal(formatAuditFieldValueVi('RESOLVED', 'status'), 'Đã hoàn tất');
    assert.equal(formatAuditFieldValueVi('SUCCEEDED', 'status'), 'Thành công');
    assert.equal(formatAuditFieldValueVi('DRAFT', 'status'), 'Bản nháp');
    assert.match(
      formatAuditFieldValueVi('2026-12-28T06:56:46.412Z', 'resolvedAt'),
      /\d{2}\/\d{2}\/2026/,
    );
    assert.match(
      formatAuditFieldValueVi(251000, 'compensationVnd'),
      /251[.,]000/,
    );
    assert.equal(
      formatAuditFieldValueVi(
        'bd950725-71be-43ff-9111-111111111111',
        'resolvedByUserId',
      ),
      '#BD950725',
    );
  });
});
