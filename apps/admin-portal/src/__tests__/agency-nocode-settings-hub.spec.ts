import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  AgencyConnectionHealthMode,
  LoyaltyTier,
  Permission,
  Role,
  UserStatus,
} from '@atelier/contracts';
import {
  buildEmailOtpResetPayload,
  buildEmergencyRecoveryResetPayload,
} from '@/components/auth/AdminForgotPasswordModal';
import {
  buildFirstRunClaimPayload,
  formatEmergencyRecoveryArchiveTxt,
  normalizeFirstRunStatus,
} from '@/components/auth/FirstRunOwnerSetupCard';
import {
  applyPasswordChangedToAdminSession,
  applyProfileUpdatedToAdminSession,
  buildUpdateMyProfilePayload,
  shouldEnforcePasswordHandover,
} from '@/components/auth/MyAccountSecurityModal';
import {
  AGENCY_HUB_SECTIONS_META,
  applyEmailSmtpPresetValues,
  buildAgencyGroupUpdateRequest,
  buildVietQrQuicklinkPreviewUrl,
  formatConnectionHealthBadgeVi,
  normalizeBankAccountHolderUpper,
  parseAdminExceptionEmailsInput,
  resolveCurrentNetworkStorefrontUrl,
} from '@/components/tabs/AgencySettingsHubTab';
import { formatStaffHandoverCredentialsVi } from '@/components/tabs/IamAuditTab';
import { buildOmnichannelEnvPlaceholderVi } from '@/components/tabs/chatbot/OmnichannelLiveConnectModal';
import {
  ADMIN_NAV_GROUPS,
  ALL_ADMIN_NAV_ITEMS,
  canAccessAdminTab,
  getAdminNavItem,
} from '@/lib/admin-navigation';
import {
  adminFetch,
  clearAdminSession,
  type AdminStoredSession,
} from '@/lib/api-client';

const SPEC_DIR = dirname(fileURLToPath(import.meta.url));

function readPortalFile(relativeFromTestsDir: string): string {
  return readFileSync(resolve(SPEC_DIR, relativeFromTestsDir), 'utf8');
}

describe('No-Code Agency Account & Integration Hub (Admin Portal :3001)', () => {
  it('registers agency-settings nav item cleanly without static text badges and strictly gated to Role.SUPER_ADMIN', () => {
    const item = getAdminNavItem('agency-settings');
    assert.ok(item);
    assert.equal(item.label.toLowerCase(), 'cài đặt cửa hàng & kết nối');
    assert.equal(item.group, 'system-audit-settings');
    assert.equal(item.pathSlug, '/admin/agency-settings');
    assert.equal(ADMIN_NAV_GROUPS.length, 8);
    assert.equal(ALL_ADMIN_NAV_ITEMS.length, 33);

    assert.deepEqual(
      ADMIN_NAV_GROUPS.map((g) => g.id),
      [
        'overview',
        'finance-analytics',
        'sales-orders',
        'customers-cskh',
        'warehouse-inbound',
        'catalog-showcase',
        'growth-marketing',
        'system-audit-settings',
      ],
    );
    assert.ok(
      (
        ADMIN_NAV_GROUPS[0]?.label ||
        ADMIN_NAV_GROUPS[0]?.items[0]?.label ||
        ''
      )
        .toLowerCase()
        .includes('bàn trực hôm nay'),
    );
    assert.equal(
      ADMIN_NAV_GROUPS[1]?.label.toLowerCase(),
      'doanh thu & thu chi',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[2]?.label.toLowerCase(),
      'bán hàng & đơn hàng',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[3]?.label.toLowerCase(),
      'khách hàng & cskh',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[4]?.label.toLowerCase(),
      'kho hàng & nhập xưởng',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[5]?.label.toLowerCase(),
      'sản phẩm & trưng bày',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[6]?.label.toLowerCase(),
      'khuyến mãi & đối tác kol',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[7]?.label.toLowerCase(),
      'nhật ký, nhân sự & cài đặt',
    );

    assert.deepEqual(
      ALL_ADMIN_NAV_ITEMS.map((nav) => nav.key),
      [
        'dashboard',
        'analytics-bi',
        'inbound-analytics',
        'cashflow-ledger',
        'payments',
        'einvoices',
        'orders',
        'shipments-cod',
        'pos-checkout',
        'o2o-reservations',
        'rma-warranty',
        'chatbot-sessions',
        'customers',
        'product-reviews',
        'rag-kb',
        'inventory',
        'stock-count-ledger',
        'stock-transfers',
        'procurement',
        'suppliers-payables',
        'catalog',
        'catalog-taxonomy',
        'hero-stage',
        'model-styling',
        'editorial-seo',
        'channel-listings',
        'campaigns-flash-sale',
        'promotions',
        'affiliates',
        'audit-logs',
        'staff-rbac',
        'agency-settings',
        'system-health',
      ],
    );

    // Only live numeric notification counts may appear on sidebar nav items; zero static text pills
    for (const navItem of ALL_ADMIN_NAV_ITEMS) {
      assert.equal('badgeText' in navItem, false);
      assert.equal('badgeTone' in navItem, false);
    }

    const workspaceSource = readPortalFile('../components/AdminLedgerWorkspace.tsx');
    assert.equal(workspaceSource.includes('item.badgeText'), false);
    assert.equal(workspaceSource.includes('getBadgeToneClasses'), false);
    assert.equal(workspaceSource.includes('liveBadges.pendingOrdersRma'), true);
    assert.equal(workspaceSource.includes('liveBadges.lowStockCount'), true);
    assert.equal(workspaceSource.includes('liveBadges.openPoCount'), true);

    assert.equal(canAccessAdminTab([Role.SUPER_ADMIN], 'agency-settings'), true);
    assert.equal(
      canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'agency-settings'),
      false,
    );
    assert.equal(
      canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'system-health'),
      true,
    );
    assert.equal(
      canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'ops'),
      true,
    );
    assert.equal(
      canAccessAdminTab([Role.ORDER_STAFF], 'agency-settings'),
      false,
    );
    assert.equal(
      canAccessAdminTab([Role.CATALOG_AI_OPERATOR], 'agency-settings'),
      false,
    );
  });

  it('defines 6 guided visual sections with 3-step Vietnamese non-technical guides and Step-Up protection flags', () => {
    assert.equal(AGENCY_HUB_SECTIONS_META.length, 6);
    assert.deepEqual(
      AGENCY_HUB_SECTIONS_META.map((s) => s.id),
      [
        'quick_account',
        'legal_einvoice',
        'payment_banking',
        'shipping_warehouse',
        'omnichannel',
        'email_oauth',
      ],
    );

    for (const sec of AGENCY_HUB_SECTIONS_META) {
      assert.equal(sec.stepsVi.length, 3);
      for (const step of sec.stepsVi) {
        assert.ok(step.trim().length > 10);
        assert.equal(step.includes('.env'), false);
      }
    }

    assert.equal(AGENCY_HUB_SECTIONS_META[1]?.stepUpProtected, true);
    assert.equal(AGENCY_HUB_SECTIONS_META[2]?.stepUpProtected, true);
    assert.equal(AGENCY_HUB_SECTIONS_META[3]?.stepUpProtected, false);
    assert.equal(AGENCY_HUB_SECTIONS_META[4]?.stepUpProtected, false);
    assert.equal(AGENCY_HUB_SECTIONS_META[5]?.stepUpProtected, true);
  });

  it('builds Step-Up update envelopes omitting blank secrets while preserving Vault values and formatting VietQR & SMTP presets', () => {
    const paymentReq = buildAgencyGroupUpdateRequest({
      group: 'payment_banking',
      displayPayload: {
        livePaymentEnabled: true,
        bankCode: 'VCB',
        bankBin: '970436',
        bankAccountNo: '0071001234567',
        bankAccountName: 'CONG TY TNHH MINH ANH',
      },
      secretInputs: {
        sepayWebhookApiKey: '  sepay_live_key_99  ',
        sepayApiToken: '   ', // blank -> omitted so Vault keeps existing secret
        payosApiKey: '',
      },
      clearSecretFields: ['vnpayHashSecret'],
      currentPassword: 'OwnerStrongPass!2026',
    });

    assert.equal(paymentReq.currentPassword, 'OwnerStrongPass!2026');
    assert.deepEqual(paymentReq.clearSecretFields, ['vnpayHashSecret']);
    assert.equal(
      paymentReq.payload.sepayWebhookApiKey,
      'sepay_live_key_99',
    );
    assert.equal('sepayApiToken' in paymentReq.payload, false);
    assert.equal('payosApiKey' in paymentReq.payload, false);

    const oauthStepUpReq = buildAgencyGroupUpdateRequest({
      group: 'email_oauth',
      displayPayload: { googleOauthEnabled: true },
      secretInputs: {},
      otpCode: '123456',
      otpMethod: 'EMAIL_OTP',
    });
    assert.equal(oauthStepUpReq.otpCode, '123456');
    assert.equal(oauthStepUpReq.otpMethod, 'EMAIL_OTP');
    assert.equal('currentPassword' in oauthStepUpReq, false);

    // Non-Step-Up group omits currentPassword even if supplied
    const shippingReq = buildAgencyGroupUpdateRequest({
      group: 'shipping_warehouse',
      displayPayload: { ghnEnabled: true, ghnShopId: '192837' },
      secretInputs: { ghnToken: 'ghn_tok_123', ghtkToken: '' },
      currentPassword: 'ShouldNotBeAttached',
    });
    assert.equal('currentPassword' in shippingReq, false);
    assert.equal(shippingReq.payload.ghnToken, 'ghn_tok_123');
    assert.equal('ghtkToken' in shippingReq.payload, false);

    // Uppercase unaccented bank account holder normalization + VietQR URL
    assert.equal(
      normalizeBankAccountHolderUpper('Công ty TNHH Đặng Minh Ánh'),
      'CONG TY TNHH DANG MINH ANH',
    );
    const qrUrl = buildVietQrQuicklinkPreviewUrl({
      bankBin: '970436',
      bankAccountNo: '0071001234567',
      bankAccountName: 'Nguyễn Minh Anh',
      amountVnd: 10000,
      transferContent: 'TRYVIBE KIEMTRA',
    });
    assert.ok(
      qrUrl.startsWith(
        'https://img.vietqr.io/image/970436-0071001234567-compact2.png?',
      ),
    );
    assert.ok(qrUrl.includes('accountName=NGUYEN+MINH+ANH'));

    // 1-click Gmail & Microsoft 365 SMTP presets
    const gmail = applyEmailSmtpPresetValues('GMAIL', {
      smtpHost: '127.0.0.1',
      smtpPort: 1025,
      smtpSecure: false,
    });
    assert.deepEqual(gmail, {
      smtpPreset: 'GMAIL',
      smtpHost: 'smtp.gmail.com',
      smtpPort: 465,
      smtpSecure: true,
    });

    const m365 = applyEmailSmtpPresetValues('MICROSOFT_365', gmail);
    assert.deepEqual(m365, {
      smtpPreset: 'MICROSOFT_365',
      smtpHost: 'smtp.office365.com',
      smtpPort: 587,
      smtpSecure: false,
    });

    assert.deepEqual(
      parseAdminExceptionEmailsInput(
        ' Owner@TryVibe.vn, quanly@gmail.com;\nOWNER@tryvibe.vn ',
      ),
      ['owner@tryvibe.vn', 'quanly@gmail.com'],
    );

    assert.equal(
      resolveCurrentNetworkStorefrontUrl('http://localhost:3000/'),
      '',
    );
    assert.equal(
      resolveCurrentNetworkStorefrontUrl('http://127.0.0.1:3000/'),
      '',
    );
    assert.equal(
      resolveCurrentNetworkStorefrontUrl('http://192.168.1.25:3000/'),
      'http://192.168.1.25:3000',
    );
    assert.equal(
      resolveCurrentNetworkStorefrontUrl(
        'https://tryvibe-3000.asse.devtunnels.ms/',
      ),
      'https://tryvibe-3000.asse.devtunnels.ms',
    );

    assert.equal(
      formatConnectionHealthBadgeVi(AgencyConnectionHealthMode.LIVE_CONNECTED)
        .tone,
      'emerald',
    );
    assert.equal(
      formatConnectionHealthBadgeVi(
        AgencyConnectionHealthMode.NEEDS_VERIFICATION,
      ).tone,
      'amber',
    );
    assert.equal(
      formatConnectionHealthBadgeVi(AgencyConnectionHealthMode.LOCAL_FALLBACK)
        .tone,
      'stone',
    );
  });

  it('validates First-Run Owner Claim, Forgot Password, My Account Forced Handover & Staff Handover helpers', async () => {
    const status = normalizeFirstRunStatus({
      needsOwnerSetup: true,
      agencyDisplayName: 'Đại lý Minh Anh',
    });
    assert.deepEqual(status, {
      needsOwnerSetup: true,
      ownerClaimed: false,
      agencyDisplayName: 'Đại lý Minh Anh',
    });

    const claimPayload = buildFirstRunClaimPayload({
      fullName: '  Nguyễn Minh Anh ',
      agencyDisplayName: ' Đại lý Minh Anh ',
      sellerLegalName: ' CÔNG TY TNHH MINH ANH ',
      email: ' Owner@MinhAnh.VN ',
      phone: ' 0901234568 ',
      password: 'StrongPassword!123',
      confirmPassword: 'StrongPassword!123',
    });
    assert.equal(claimPayload.email, 'owner@minhanh.vn');
    assert.equal(claimPayload.agencyDisplayName, 'Đại lý Minh Anh');
    assert.equal(claimPayload.sellerLegalName, 'CÔNG TY TNHH MINH ANH');

    const codes = [
      'TV-1111-AAAA',
      'TV-2222-BBBB',
      'TV-3333-CCCC',
      'TV-4444-DDDD',
      'TV-5555-EEEE',
      'TV-6666-FFFF',
      'TV-7777-GGGG',
      'TV-8888-HHHH',
    ];
    const archiveTxt = formatEmergencyRecoveryArchiveTxt({
      agencyDisplayName: 'Đại lý Minh Anh',
      ownerEmail: 'owner@minhanh.vn',
      codes,
      generatedAtIso: '2026-12-23T07:30:00.000Z',
    });
    assert.ok(archiveTxt.includes('01. TV-1111-AAAA'));
    assert.ok(archiveTxt.includes('08. TV-8888-HHHH'));

    const otpReset = buildEmailOtpResetPayload({
      email: ' Staff@MinhAnh.vn ',
      otpCode: ' 654321 ',
      newPassword: 'NewStaffPassword!9',
    });
    assert.deepEqual(otpReset, {
      email: 'staff@minhanh.vn',
      code: '654321',
      otp: '654321',
      newPassword: 'NewStaffPassword!9',
    });

    const recoveryReset = buildEmergencyRecoveryResetPayload({
      email: ' Owner@MinhAnh.vn ',
      recoveryCode: ' tv-1111-aaaa ',
      newPassword: 'RecoveredPassword!9',
    });
    assert.deepEqual(recoveryReset, {
      email: 'owner@minhanh.vn',
      recoveryCode: 'TV-1111-AAAA',
      newPassword: 'RecoveredPassword!9',
    });

    // Forced Temporary Password Handover lifecycle
    const mockSession: AdminStoredSession = {
      accessToken: 'old-jwt-token',
      csrfToken: 'old-csrf',
      mfaRequired: false,
      mfaVerified: true,
      user: {
        id: '00000000-0000-4000-8000-000000000009',
        email: 'staff@tryvibe.vn',
        fullName: 'Nhân viên CSKH',
        phone: '0909888777',
        status: UserStatus.ACTIVE,
        roles: [Role.ORDER_STAFF],
        permissions: [Permission.ORDER_READ],
        permissionVersion: 2,
        mfaEnabled: false,
        mfaVerified: true,
        mustChangePassword: true,
        supplierId: null,
        loyaltyTier: LoyaltyTier.MEMBER,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    };

    assert.equal(shouldEnforcePasswordHandover(mockSession, false), false);
    assert.equal(shouldEnforcePasswordHandover(mockSession, true), true);

    const unlockedSession = applyPasswordChangedToAdminSession(mockSession, {
      changed: true,
      accessToken: 'fresh-rotated-jwt',
      csrfToken: 'fresh-csrf',
    });
    assert.equal(unlockedSession.user.mustChangePassword, false);
    assert.equal(unlockedSession.accessToken, 'fresh-rotated-jwt');
    assert.equal(shouldEnforcePasswordHandover(unlockedSession, true), false);

    const profileCheckSameEmail = buildUpdateMyProfilePayload({
      currentEmail: 'staff@tryvibe.vn',
      fullName: 'Nhân viên CSKH Mới',
      phone: '0911222333',
      email: 'staff@tryvibe.vn',
      currentPassword: '',
    });
    assert.equal(profileCheckSameEmail.emailChanged, false);
    assert.equal('currentPassword' in profileCheckSameEmail.payload, false);

    const profileCheckNewEmail = buildUpdateMyProfilePayload({
      currentEmail: 'staff@tryvibe.vn',
      fullName: 'Nhân viên CSKH Mới',
      phone: '',
      email: 'new.staff@tryvibe.vn',
      currentPassword: 'MyCurrentPassword!1',
    });
    assert.equal(profileCheckNewEmail.emailChanged, true);
    assert.equal(
      profileCheckNewEmail.payload.currentPassword,
      'MyCurrentPassword!1',
    );
    assert.equal(profileCheckNewEmail.payload.phone, null);

    const updatedProfileSession = applyProfileUpdatedToAdminSession(
      unlockedSession,
      {
        ...unlockedSession.user,
        fullName: 'Nhân viên CSKH Mới',
        email: 'new.staff@tryvibe.vn',
      },
    );
    assert.equal(updatedProfileSession.user.email, 'new.staff@tryvibe.vn');

    const handoverCopy = formatStaffHandoverCredentialsVi({
      fullName: 'Trần Thu Hà',
      email: 'ha.tran@tryvibe.vn',
      temporaryPassword: 'TV-Temp#9821',
      portalUrl: 'http://localhost:3001',
      mustChangePassword: true,
    });
    assert.ok(handoverCopy.includes('ha.tran@tryvibe.vn'));
    assert.ok(handoverCopy.includes('TV-Temp#9821'));

    // Unauthenticated public auth endpoints work via adminFetch without Bearer short-circuit
    const originalFetch = globalThis.fetch;
    clearAdminSession('logout');
    try {
      let calledUrl = '';
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        calledUrl = String(input);
        return new Response(
          JSON.stringify({
            success: true,
            data: {
              needsOwnerSetup: false,
              agencyDisplayName: 'TryVibe Fashion Store',
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch;

      const firstRunRes = await adminFetch('/api/v1/auth/first-run-status', {
        skipAuthRefresh: true,
      });
      assert.equal(firstRunRes.ok, true);
      assert.ok(calledUrl.endsWith('/api/v1/auth/first-run-status'));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('enforces ZERO .env technical jargon in user-facing UI across AgencySettingsHubTab, OmnichannelLiveConnectModal, ChatbotSessionsTab & Auth components', () => {
    const hubSrc = readPortalFile('../components/tabs/AgencySettingsHubTab.tsx');
    const omniModalSrc = readPortalFile(
      '../components/tabs/chatbot/OmnichannelLiveConnectModal.tsx',
    );
    const sessionsTabSrc = readPortalFile(
      '../components/tabs/ChatbotSessionsTab.tsx',
    );
    const firstRunSrc = readPortalFile(
      '../components/auth/FirstRunOwnerSetupCard.tsx',
    );
    const forgotSrc = readPortalFile(
      '../components/auth/AdminForgotPasswordModal.tsx',
    );
    const myAccountSrc = readPortalFile(
      '../components/auth/MyAccountSecurityModal.tsx',
    );
    const workspaceSrc = readPortalFile(
      '../components/AdminLedgerWorkspace.tsx',
    );
    const iamSrc = readPortalFile('../components/tabs/IamAuditTab.tsx');

    // 1. Zero .env substring in all new No-Code Agency & Auth components and ChatbotSessionsTab
    for (const [name, src] of [
      ['AgencySettingsHubTab.tsx', hubSrc],
      ['ChatbotSessionsTab.tsx', sessionsTabSrc],
      ['FirstRunOwnerSetupCard.tsx', firstRunSrc],
      ['AdminForgotPasswordModal.tsx', forgotSrc],
      ['MyAccountSecurityModal.tsx', myAccountSrc],
    ] as const) {
      assert.equal(
        src.includes('.env'),
        false,
        `${name} must contain zero ".env" technical wording`,
      );
      assert.doesNotMatch(src, /Math\.random\s*\(/);
    }

    // 2. OmnichannelLiveConnectModal has zero ".env" wording (only internal `.envKey` descriptor property accesses)
    const omniWithoutEnvKeyProp = omniModalSrc.replace(/\.envKey\b/g, '');
    assert.equal(
      omniWithoutEnvKeyProp.includes('.env'),
      false,
      'OmnichannelLiveConnectModal.tsx must not expose any ".env" text',
    );
    assert.equal(
      buildOmnichannelEnvPlaceholderVi({
        configured: true,
        maskedHint: '••••99a1',
        fallbackPlaceholder: 'Nhập khóa',
      }).includes('.env'),
      false,
    );

    // 3. AdminLedgerWorkspace OAuth hint has zero ".env" mention and guides to Cài đặt & Kết nối Đại lý
    const workspaceWithoutProcessEnv = workspaceSrc.replace(
      /process\.env\.[A-Z0-9_]+/g,
      '',
    );
    assert.equal(
      workspaceWithoutProcessEnv.includes('.env'),
      false,
      'AdminLedgerWorkspace.tsx must not tell users to edit .env files',
    );
    assert.ok(
      workspaceSrc.includes(
        'Cài đặt & Kết nối Đại lý → Email & Đăng nhập nhanh',
      ),
    );

    // 4. Required data-testids across Hub, Workspace & IAM
    for (const testId of [
      'agency-hub-section-quick_account',
      'agency-hub-section-legal_einvoice',
      'agency-hub-section-payment_banking',
      'agency-hub-section-shipping_warehouse',
      'agency-hub-section-omnichannel',
      'agency-hub-section-email_oauth',
      'live-receipt-header-preview',
      'live-vietqr-preview-card',
      'generate-test-vietqr-btn',
      'send-test-email-btn',
      'email-public-storefront-url-input',
      'email-fill-current-network-url-btn',
      'agency-step-up-password-modal',
    ]) {
      assert.ok(
        hubSrc.includes(`data-testid="${testId}"`),
        `AgencySettingsHubTab missing data-testid="${testId}"`,
      );
    }

    assert.ok(
      workspaceSrc.includes('data-testid="open-my-account-modal-btn"'),
    );
    assert.ok(
      workspaceSrc.includes('data-testid="open-admin-forgot-password-btn"'),
    );
    assert.ok(iamSrc.includes('data-testid="reset-staff-password-btn"'));
    assert.ok(iamSrc.includes('data-testid="edit-staff-profile-btn"'));
    assert.ok(iamSrc.includes('data-testid="copy-staff-handover-btn"'));
  });
});
