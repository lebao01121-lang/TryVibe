import { describe, expect, it } from 'vitest';
import {
  AGENCY_GROUP_SECRET_FIELDS,
  AGENCY_NAPAS_BANKS,
  AdminResetStaffPasswordRequestSchema,
  AdminResetStaffPasswordResponseSchema,
  AdminUpdateStaffProfileRequestSchema,
  AgencyConnectionHealthModeSchema,
  AgencyGroupMaskedStateSchema,
  AgencySettingGroupSchema,
  AgencySettingsOverviewResponseSchema,
  CreatePaymentIntentDtoSchema,
  CreateSocialPostInputSchema,
  DecryptedAgencyRuntimeSnapshotSchema,
  EmailOAuthDisplayConfigSchema,
  EmailOAuthRuntimeConfigSchema,
  EmergencyRecoveryResetPasswordRequestSchema,
  ErrorCode,
  ErrorCodeSchema,
  FirstRunClaimOwnerRequestSchema,
  FirstRunClaimOwnerResponseSchema,
  FirstRunStatusResponseSchema,
  KolDeliverableStatus,
  LegalEinvoiceDisplayConfigSchema,
  LegalEinvoiceRuntimeConfigSchema,
  LoyaltyTier,
  OmnichannelDisplayConfigSchema,
  OmnichannelOAuthStartRequestSchema,
  OmnichannelRuntimeConfigSchema,
  PaymentBankingDisplayConfigSchema,
  PaymentBankingRuntimeConfigSchema,
  PaymentProvider,
  Permission,
  PublicAgencyProfileResponseSchema,
  PublishSocialPostInputSchema,
  RegenerateRecoveryCodesRequestSchema,
  RegenerateRecoveryCodesResponseSchema,
  Role,
  STEP_UP_REQUIRED_SETTING_GROUPS,
  ShippingWarehouseDisplayConfigSchema,
  ShippingWarehouseRuntimeConfigSchema,
  TestAgencyIntegrationRequestSchema,
  TestAgencyIntegrationResponseSchema,
  TestSocialWebhookInputSchema,
  UpdateAgencySettingsGroupRequestSchema,
  UpdateEmailOAuthConfigSchema,
  UpdateKolSeedingDeliverableInputSchema,
  UpdateLegalEinvoiceConfigSchema,
  UpdateMyAccountProfileRequestSchema,
  UpdateOmnichannelConfigSchema,
  UpdateOmnichannelConnectorsRequestSchema,
  UpdatePaymentBankingConfigSchema,
  UpdateShippingWarehouseConfigSchema,
  UpdateShopeeShopConnectorInputSchema,
  UpdateTiktokShopConnectorInputSchema,
  UserStatus,
  UserSummaryDtoSchema,
  UserSummarySchema,
  canReadCostPrice,
  findNapasBankByCodeOrBin,
  isStepUpRequiredForSettingGroup,
  maskSecretLast4,
  redactRestrictedFields,
} from '../index';

describe('@atelier/contracts — No-Code Agency Settings & Account Lifecycle Contracts', () => {
  it('exports all 14 required NAPAS 247 banks and resolves by code, alias, or 6-digit BIN', () => {
    const expectedPairs: ReadonlyArray<[string, string]> = [
      ['MB', '970422'],
      ['VCB', '970436'],
      ['TCB', '970407'],
      ['ACB', '970416'],
      ['BIDV', '970418'],
      ['CTG', '970415'],
      ['VPB', '970432'],
      ['TPB', '970423'],
      ['STB', '970403'],
      ['HDB', '970437'],
      ['VIB', '970441'],
      ['MSB', '970426'],
      ['OCB', '970448'],
      ['SHB', '970443'],
    ];

    expect(AGENCY_NAPAS_BANKS.length).toBe(14);

    for (const [code, bin] of expectedPairs) {
      const byCode = findNapasBankByCodeOrBin(code.toLowerCase());
      const byBin = findNapasBankByCodeOrBin(bin);
      expect(byCode?.code).toBe(code);
      expect(byCode?.bin).toBe(bin);
      expect(byBin?.code).toBe(code);
      expect(byBin?.bin).toBe(bin);
    }

    // Alias lookup for VietinBank (ICB -> CTG) and MB Bank
    expect(findNapasBankByCodeOrBin('ICB')?.code).toBe('CTG');
    expect(findNapasBankByCodeOrBin('Vietcombank')?.bin).toBe('970436');
    expect(findNapasBankByCodeOrBin('')).toBeNull();
    expect(findNapasBankByCodeOrBin('UNKNOWN_BANK')).toBeNull();
  });

  it('masks secret strings safely as ••••last4 and never leaks short strings', () => {
    expect(maskSecretLast4(undefined)).toBeNull();
    expect(maskSecretLast4('   ')).toBeNull();
    expect(maskSecretLast4('1234')).toBe('••••');
    expect(maskSecretLast4('sk_live_tryvibe_9876')).toBe('••••9876');
  });

  it('validates setting groups, step-up policy, health modes, and new ErrorCode entries', () => {
    expect(AgencySettingGroupSchema.options).toEqual([
      'legal_einvoice',
      'payment_banking',
      'shipping_warehouse',
      'omnichannel',
      'email_oauth',
    ]);
    expect(STEP_UP_REQUIRED_SETTING_GROUPS).toEqual([
      'legal_einvoice',
      'payment_banking',
      'email_oauth',
    ]);
    expect(isStepUpRequiredForSettingGroup('payment_banking')).toBe(true);
    expect(isStepUpRequiredForSettingGroup('legal_einvoice')).toBe(true);
    expect(isStepUpRequiredForSettingGroup('email_oauth')).toBe(true);
    expect(isStepUpRequiredForSettingGroup('shipping_warehouse')).toBe(false);
    expect(isStepUpRequiredForSettingGroup('omnichannel')).toBe(false);

    expect(AgencyConnectionHealthModeSchema.options).toEqual([
      'LIVE_CONNECTED',
      'LOCAL_FALLBACK',
      'NEEDS_VERIFICATION',
    ]);

    expect(ErrorCodeSchema.parse(ErrorCode.OWNER_ALREADY_CLAIMED)).toBe('OWNER_ALREADY_CLAIMED');
    expect(ErrorCodeSchema.parse(ErrorCode.STEP_UP_AUTH_REQUIRED)).toBe('STEP_UP_AUTH_REQUIRED');
    expect(ErrorCodeSchema.parse(ErrorCode.RECOVERY_CODE_INVALID)).toBe('RECOVERY_CODE_INVALID');
  });

  it('strips secret keys from Display schemas while preserving them in Update & Runtime schemas', () => {
    const legalRaw = {
      agencyDisplayName: 'Đại lý Chuỗi cung ứng Minh Châu',
      sellerLegalName: 'CÔNG TY TNHH MINH CHÂU',
      misaPassword: 'super-secret-misa-pass',
      vnptAcPass: 'vnpt-ac-secret',
    };
    const legalDisplay = LegalEinvoiceDisplayConfigSchema.parse(legalRaw);
    expect(legalDisplay.defaultVatRatePct).toBe(8);
    expect(legalDisplay.defaultSymbol).toBe('1C26TTR');
    expect('misaPassword' in legalDisplay).toBe(false);
    expect('vnptAcPass' in legalDisplay).toBe(false);

    const legalRuntime = LegalEinvoiceRuntimeConfigSchema.parse(legalRaw);
    expect(legalRuntime.misaPassword).toBe('super-secret-misa-pass');
    expect(UpdateLegalEinvoiceConfigSchema.parse({ misaPassword: 'abc' }).misaPassword).toBe('abc');

    const payRaw = {
      bankCode: 'VCB',
      bankBin: '970436',
      bankAccountNo: '001100999888',
      sepayApiToken: 'sepay-live-tok-1234',
      payosChecksumKey: 'payos-checksum-5678',
    };
    const payDisplay = PaymentBankingDisplayConfigSchema.parse(payRaw);
    expect('sepayApiToken' in payDisplay).toBe(false);
    expect('payosChecksumKey' in payDisplay).toBe(false);
    expect(PaymentBankingRuntimeConfigSchema.parse(payRaw).sepayApiToken).toBe(
      'sepay-live-tok-1234',
    );
    expect(UpdatePaymentBankingConfigSchema.parse({ livePaymentEnabled: true }).livePaymentEnabled).toBe(
      true,
    );

    const shipRaw = {
      ghnEnabled: true,
      ghnToken: 'ghn-secret-token',
      ghtkToken: 'ghtk-secret-token',
    };
    const shipDisplay = ShippingWarehouseDisplayConfigSchema.parse(shipRaw);
    expect('ghnToken' in shipDisplay).toBe(false);
    expect(ShippingWarehouseRuntimeConfigSchema.parse(shipRaw).ghnToken).toBe('ghn-secret-token');
    expect(UpdateShippingWarehouseConfigSchema.parse({ ghnShopId: '19283' }).ghnShopId).toBe(
      '19283',
    );

    const omniRaw = {
      zaloZnsEnabled: true,
      zaloZnsAppId: '123456',
      zaloZnsSecretKey: 'zns-secret',
      zaloZnsRefreshToken: 'zns-refresh',
    };
    const omniDisplay = OmnichannelDisplayConfigSchema.parse(omniRaw);
    expect('zaloZnsSecretKey' in omniDisplay).toBe(false);
    expect(OmnichannelRuntimeConfigSchema.parse(omniRaw).zaloZnsSecretKey).toBe('zns-secret');
    expect(UpdateOmnichannelConfigSchema.parse({ zaloZnsEnabled: false }).zaloZnsEnabled).toBe(
      false,
    );

    const emailRaw = {
      emailMode: 'LIVE_SMTP' as const,
      smtpPreset: 'GMAIL' as const,
      smtpUser: 'owner@agency.vn',
      publicStorefrontUrl: '  https://shop.tryvibe.vn  ',
      smtpPass: 'abcd efgh ijkl mnop',
      googleClientSecret: 'GOCSPX-secret',
    };
    const emailDisplay = EmailOAuthDisplayConfigSchema.parse(emailRaw);
    expect(emailDisplay.publicStorefrontUrl).toBe('https://shop.tryvibe.vn');
    expect('smtpPass' in emailDisplay).toBe(false);
    expect('googleClientSecret' in emailDisplay).toBe(false);
    expect(EmailOAuthRuntimeConfigSchema.parse(emailRaw).smtpPass).toBe('abcd efgh ijkl mnop');
    expect(EmailOAuthRuntimeConfigSchema.parse(emailRaw).publicStorefrontUrl).toBe(
      'https://shop.tryvibe.vn',
    );
    expect(
      UpdateEmailOAuthConfigSchema.parse({
        smtpPort: 465,
        publicStorefrontUrl: 'https://abc-3000.asse.devtunnels.ms',
      }),
    ).toMatchObject({
      smtpPort: 465,
      publicStorefrontUrl: 'https://abc-3000.asse.devtunnels.ms',
    });

    expect(Object.keys(AGENCY_GROUP_SECRET_FIELDS).sort()).toEqual([
      'email_oauth',
      'legal_einvoice',
      'omnichannel',
      'payment_banking',
      'shipping_warehouse',
    ]);
  });

  it('validates overview, update envelope, public profile, integration test, and runtime snapshot schemas', () => {
    const now = new Date().toISOString();
    const overview = AgencySettingsOverviewResponseSchema.parse({
      groups: {
        legal_einvoice: {
          group: 'legal_einvoice',
          healthMode: 'LOCAL_FALLBACK',
          stepUpRequired: true,
          persistedInVault: false,
          configuredSecrets: { misaPassword: false },
          maskedHints: { misaPassword: null },
          lastVerifiedAt: null,
          lastVerifyOk: null,
          updatedByEmail: null,
          versionSeq: 0,
          updatedAt: null,
          display: LegalEinvoiceDisplayConfigSchema.parse({}),
        },
        payment_banking: {
          group: 'payment_banking',
          healthMode: 'LIVE_CONNECTED',
          stepUpRequired: true,
          persistedInVault: true,
          configuredSecrets: { sepayApiToken: true },
          maskedHints: { sepayApiToken: '••••1234' },
          lastVerifiedAt: now,
          lastVerifyOk: true,
          updatedByEmail: 'owner@agency.vn',
          versionSeq: 2,
          updatedAt: now,
          display: PaymentBankingDisplayConfigSchema.parse({ livePaymentEnabled: true }),
        },
        shipping_warehouse: {
          group: 'shipping_warehouse',
          healthMode: 'LOCAL_FALLBACK',
          stepUpRequired: false,
          persistedInVault: false,
          configuredSecrets: {},
          maskedHints: {},
          lastVerifiedAt: null,
          lastVerifyOk: null,
          updatedByEmail: null,
          versionSeq: 0,
          updatedAt: null,
          display: ShippingWarehouseDisplayConfigSchema.parse({}),
        },
        omnichannel: {
          group: 'omnichannel',
          healthMode: 'LOCAL_FALLBACK',
          stepUpRequired: false,
          persistedInVault: false,
          configuredSecrets: {},
          maskedHints: {},
          lastVerifiedAt: null,
          lastVerifyOk: null,
          updatedByEmail: null,
          versionSeq: 0,
          updatedAt: null,
          display: OmnichannelDisplayConfigSchema.parse({}),
        },
        email_oauth: {
          group: 'email_oauth',
          healthMode: 'NEEDS_VERIFICATION',
          stepUpRequired: true,
          persistedInVault: true,
          configuredSecrets: { smtpPass: true },
          maskedHints: { smtpPass: '••••abcd' },
          lastVerifiedAt: null,
          lastVerifyOk: null,
          updatedByEmail: 'owner@agency.vn',
          versionSeq: 1,
          updatedAt: now,
          display: EmailOAuthDisplayConfigSchema.parse({ emailMode: 'LIVE_SMTP' }),
        },
      },
      napasBanks: [...AGENCY_NAPAS_BANKS],
      generatedAt: now,
    });

    expect(AgencyGroupMaskedStateSchema.parse(overview.groups.payment_banking).versionSeq).toBe(2);

    const updateReq = UpdateAgencySettingsGroupRequestSchema.parse({
      currentPassword: 'OwnerPassword123!',
      payload: { bankCode: 'VCB', bankAccountNo: '0011223344' },
    });
    expect(updateReq.skipLiveVerify).toBe(false);
    expect(updateReq.clearSecretFields).toEqual([]);

    const publicProfile = PublicAgencyProfileResponseSchema.parse({
      agencyDisplayName: 'TryVibe Fashion Store',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE',
      sellerTaxCode: '0109998888',
      sellerAddress: '88 Tràng Tiền, Hà Nội',
      hotlinePhone: '02438882026',
      billingEmail: 'cskh@tryvibe.vn',
      updatedAt: now,
    });
    expect(publicProfile.agencyDisplayName).toBe('TryVibe Fashion Store');

    const probeReq = TestAgencyIntegrationRequestSchema.parse({
      group: 'email_oauth',
      provider: 'SMTP',
      recipientEmail: 'owner@agency.vn',
    });
    expect(probeReq.group).toBe('email_oauth');

    const probeRes = TestAgencyIntegrationResponseSchema.parse({
      group: 'email_oauth',
      provider: 'SMTP',
      ok: true,
      latencyMs: 142,
      summaryVi: 'Đã gửi email kiểm tra thành công tới owner@agency.vn.',
      checkedAt: now,
      previewPayload: { recipientEmail: 'owner@agency.vn' },
    });
    expect(probeRes.ok).toBe(true);

    const snapshot = DecryptedAgencyRuntimeSnapshotSchema.parse({
      legal_einvoice: {},
      payment_banking: {},
      shipping_warehouse: {},
      omnichannel: {},
      email_oauth: {},
      generatedAt: now,
    });
    expect(snapshot.legal_einvoice.defaultSymbol).toBe('1C26TTR');
  });

  it('validates UserSummarySchema.mustChangePassword and all Owner/Staff account lifecycle schemas', () => {
    const now = new Date().toISOString();
    const sampleUser = UserSummarySchema.parse({
      id: '11111111-1111-4111-8111-111111111111',
      email: 'staff@agency.vn',
      fullName: 'Nhân viên Kho Ca Sáng',
      status: UserStatus.ACTIVE,
      roles: [Role.WAREHOUSE_MANAGER],
      permissions: [],
      permissionVersion: 2,
      mfaEnabled: false,
      mustChangePassword: true,
      supplierId: null,
      loyaltyTier: LoyaltyTier.BRONZE,
      createdAt: now,
    });
    expect(sampleUser.mustChangePassword).toBe(true);
    expect(UserSummaryDtoSchema.parse(sampleUser).mustChangePassword).toBe(true);

    expect(
      FirstRunStatusResponseSchema.parse({
        needsOwnerSetup: true,
        agencyDisplayName: 'TryVibe Fashion Store',
      }).needsOwnerSetup,
    ).toBe(true);

    const claimReq = FirstRunClaimOwnerRequestSchema.parse({
      fullName: 'Nguyễn Minh Châu',
      email: 'owner@minhchau.vn',
      phone: '0909123456',
      agencyDisplayName: 'Đại lý Thời trang Minh Châu',
      sellerLegalName: 'CÔNG TY TNHH THỜI TRANG MINH CHÂU',
      password: 'StrongPassword2026!',
    });
    expect(claimReq.email).toBe('owner@minhchau.vn');

    const codes = Array.from({ length: 8 }, (_, idx) => `TV-8F4${idx}-92LM`);
    const claimRes = FirstRunClaimOwnerResponseSchema.parse({
      session: {
        accessToken: 'jwt-token',
        csrfToken: 'csrf-token',
        mfaRequired: false,
        user: { ...sampleUser, roles: [Role.SUPER_ADMIN], mustChangePassword: false },
      },
      emergencyRecoveryCodes: codes,
    });
    expect(claimRes.emergencyRecoveryCodes).toHaveLength(8);

    expect(
      EmergencyRecoveryResetPasswordRequestSchema.parse({
        email: 'owner@minhchau.vn',
        recoveryCode: 'TV-8F40-92LM',
        newPassword: 'NewOwnerPassword2026!',
      }).recoveryCode,
    ).toBe('TV-8F40-92LM');

    expect(
      RegenerateRecoveryCodesRequestSchema.parse({
        currentPassword: 'NewOwnerPassword2026!',
      }).currentPassword,
    ).toBe('NewOwnerPassword2026!');

    expect(
      RegenerateRecoveryCodesResponseSchema.parse({
        emergencyRecoveryCodes: codes,
        generatedAt: now,
      }).emergencyRecoveryCodes,
    ).toHaveLength(8);

    expect(
      UpdateMyAccountProfileRequestSchema.parse({
        fullName: 'Nguyễn Minh Châu (Chủ đại lý)',
        email: 'new-owner@minhchau.vn',
        currentPassword: 'NewOwnerPassword2026!',
      }).email,
    ).toBe('new-owner@minhchau.vn');

    const staffResetReq = AdminResetStaffPasswordRequestSchema.parse({});
    expect(staffResetReq.forceChangeOnNextLogin).toBe(true);

    const staffResetRes = AdminResetStaffPasswordResponseSchema.parse({
      userId: sampleUser.id,
      temporaryPassword: 'Tv9#Km4Pq7Rx',
      autoGenerated: true,
      mustChangePassword: true,
      revokedSessionsCount: 3,
      resetAt: now,
      user: sampleUser,
    });
    expect(staffResetRes.mustChangePassword).toBe(true);

    expect(
      AdminUpdateStaffProfileRequestSchema.parse({
        fullName: 'Nhân viên Kho Ca Chiều',
        phone: '0912345678',
      }).phone,
    ).toBe('0912345678');
  });

  it('V-19: rejects non-HTTP(S) schemes, credentials, and control chars in T-VAN & agency URL fields while allowing empty strings', () => {
    // Valid https/http/empty values pass
    expect(
      UpdateLegalEinvoiceConfigSchema.parse({
        misaApiUrl: 'https://api.meinvoice.vn',
        vnptApiUrl: '',
        viettelApiUrl: 'http://sandbox.viettel.vn/api',
      }),
    ).toMatchObject({
      misaApiUrl: 'https://api.meinvoice.vn',
      vnptApiUrl: '',
      viettelApiUrl: 'http://sandbox.viettel.vn/api',
    });

    const badUrls = [
      'file:///etc/passwd',
      'gopher://127.0.0.1:6379/_INFO',
      'ftp://evil.example/invoice',
      'javascript:alert(1)',
      'https://admin:secret@api.meinvoice.vn',
      'https://api.meinvoice.vn/\r\nX-Injected: 1',
      'not-a-valid-url',
    ];

    for (const badUrl of badUrls) {
      expect(
        UpdateLegalEinvoiceConfigSchema.safeParse({ misaApiUrl: badUrl }).success,
        `misaApiUrl should reject ${badUrl}`,
      ).toBe(false);
      expect(
        UpdateLegalEinvoiceConfigSchema.safeParse({ vnptApiUrl: badUrl }).success,
        `vnptApiUrl should reject ${badUrl}`,
      ).toBe(false);
      expect(
        UpdateLegalEinvoiceConfigSchema.safeParse({ viettelApiUrl: badUrl }).success,
        `viettelApiUrl should reject ${badUrl}`,
      ).toBe(false);
      expect(
        LegalEinvoiceDisplayConfigSchema.safeParse({ misaApiUrl: badUrl }).success,
        `LegalEinvoiceDisplayConfigSchema should reject ${badUrl}`,
      ).toBe(false);
      expect(
        UpdateOmnichannelConfigSchema.safeParse({ publicWebhookBaseUrl: badUrl }).success,
        `publicWebhookBaseUrl should reject ${badUrl}`,
      ).toBe(false);
      expect(
        UpdateEmailOAuthConfigSchema.safeParse({ publicStorefrontUrl: badUrl }).success,
        `publicStorefrontUrl should reject ${badUrl}`,
      ).toBe(false);
    }
  });

  it('R2-H02: enforces dynamic grantedPermissions on canReadCostPrice and redactRestrictedFields while preserving backward compatibility', () => {
    const sample = { skuCode: 'AT-BLZ-01', retailPriceVnd: 1_990_000, costPriceVnd: 680_000 };

    // Legacy fallback when grantedPermissions is omitted
    expect(canReadCostPrice([Role.WAREHOUSE_MANAGER])).toBe(true);
    expect(redactRestrictedFields(sample, [Role.WAREHOUSE_MANAGER]).costPriceVnd).toBe(680_000);

    // Revoked cost permission on WAREHOUSE_MANAGER -> denied & redacted (no static ROLE_PERMISSIONS fallback)
    expect(canReadCostPrice([Role.WAREHOUSE_MANAGER], [Permission.INVENTORY_STOCK_READ])).toBe(
      false,
    );
    expect(canReadCostPrice([Role.WAREHOUSE_MANAGER], [])).toBe(false);
    const redactedWh = redactRestrictedFields(sample, [Role.WAREHOUSE_MANAGER], []);
    expect('costPriceVnd' in redactedWh).toBe(false);
    expect(redactedWh.retailPriceVnd).toBe(1_990_000);

    // Explicitly granted cost permission -> allowed
    expect(
      canReadCostPrice([Role.WAREHOUSE_MANAGER], [Permission.PROCUREMENT_COST_PRICE_READ]),
    ).toBe(true);
    expect(canReadCostPrice([Role.ORDER_STAFF], [Permission.FINANCE_COST_PRICE_READ])).toBe(true);

    // SUPER_ADMIN always retains full access even if grantedPermissions array is empty
    expect(canReadCostPrice([Role.SUPER_ADMIN], [])).toBe(true);
    expect(redactRestrictedFields(sample, [Role.SUPER_ADMIN], []).costPriceVnd).toBe(680_000);
  });

  it('R2-M06: rejects non-HTTP(S) schemes and embedded credentials across omnichannel, marketing webhook/KOL, and payment returnUrl contracts', () => {
    const badUrls = [
      'file:///etc/passwd',
      'gopher://127.0.0.1:6379/_INFO',
      'javascript:alert(1)',
      'ftp://internal.host/dump',
      'https://user:secret@hooks.example.com/webhook',
      'https://hooks.example.com/\r\ninjected',
    ];

    // Valid optional empty / null / https cases remain intact
    expect(UpdateShopeeShopConnectorInputSchema.parse({ apiBaseUrl: '' }).apiBaseUrl).toBe('');
    expect(
      UpdateTiktokShopConnectorInputSchema.parse({ apiBaseUrl: 'https://open-api.tiktokglobalshop.com' })
        .apiBaseUrl,
    ).toBe('https://open-api.tiktokglobalshop.com');
    expect(
      UpdateOmnichannelConnectorsRequestSchema.parse({ publicWebhookBaseUrl: '' })
        .publicWebhookBaseUrl,
    ).toBe('');
    expect(
      OmnichannelOAuthStartRequestSchema.parse({
        portalOrigin: 'https://localhost:3001',
        redirectUri: 'https://localhost:3001/api/v1/admin/omnichannel/oauth/shopee/callback',
      }).portalOrigin,
    ).toBe('https://localhost:3001');
    expect(PublishSocialPostInputSchema.parse({ webhookTargetUrl: '' }).webhookTargetUrl).toBe('');
    expect(PublishSocialPostInputSchema.parse({ webhookTargetUrl: null }).webhookTargetUrl).toBeNull();
    expect(
      UpdateKolSeedingDeliverableInputSchema.parse({
        deliverableStatus: KolDeliverableStatus.SENT_SAMPLE,
        contentDeliverableUrl: null,
      }).contentDeliverableUrl,
    ).toBeNull();
    expect(
      CreatePaymentIntentDtoSchema.parse({
        orderId: 'ord-1',
        orderCode: 'TX-1',
        provider: PaymentProvider.VIETQR,
        amountVnd: 500_000,
        returnUrl: 'https://tryvibe.vn/checkout/result',
      }).returnUrl,
    ).toBe('https://tryvibe.vn/checkout/result');

    for (const badUrl of badUrls) {
      expect(UpdateShopeeShopConnectorInputSchema.safeParse({ apiBaseUrl: badUrl }).success).toBe(
        false,
      );
      expect(UpdateTiktokShopConnectorInputSchema.safeParse({ apiBaseUrl: badUrl }).success).toBe(
        false,
      );
      expect(
        UpdateOmnichannelConnectorsRequestSchema.safeParse({ publicWebhookBaseUrl: badUrl })
          .success,
      ).toBe(false);
      expect(OmnichannelOAuthStartRequestSchema.safeParse({ portalOrigin: badUrl }).success).toBe(
        false,
      );
      expect(OmnichannelOAuthStartRequestSchema.safeParse({ redirectUri: badUrl }).success).toBe(
        false,
      );
      expect(
        CreateSocialPostInputSchema.partial().safeParse({ webhookTargetUrl: badUrl }).success,
      ).toBe(false);
      expect(PublishSocialPostInputSchema.safeParse({ webhookTargetUrl: badUrl }).success).toBe(
        false,
      );
      expect(TestSocialWebhookInputSchema.safeParse({ webhookTargetUrl: badUrl }).success).toBe(
        false,
      );
      expect(
        UpdateKolSeedingDeliverableInputSchema.safeParse({
          deliverableStatus: KolDeliverableStatus.CONTENT_POSTED,
          contentDeliverableUrl: badUrl,
        }).success,
      ).toBe(false);
      expect(
        CreatePaymentIntentDtoSchema.safeParse({
          orderId: 'ord-1',
          orderCode: 'TX-1',
          provider: PaymentProvider.VIETQR,
          amountVnd: 500_000,
          returnUrl: badUrl,
        }).success,
      ).toBe(false);
    }
  });
});
