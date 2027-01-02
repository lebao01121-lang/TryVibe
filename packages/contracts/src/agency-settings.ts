import { z } from 'zod';
import { LoginResponseSchema, UserSummaryDtoSchema } from './auth';
import { BRAND_IDENTITY } from './brand';
import { optionalHttpUrlSchema } from './shared-web/common-utils';
import {
  ExternalMarketplacePlatformSchema,
  OmnichannelConnectorsStatusResponseSchema,
  OmnichannelPlatformVaultDisplaySummarySchema,
  UpdateFacebookMessengerConnectorInputSchema,
  UpdateOmnichannelConnectorsRequestSchema,
  UpdateShopeeShopConnectorInputSchema,
  UpdateTiktokShopConnectorInputSchema,
  UpdateZaloOaConnectorInputSchema,
} from './omnichannel-cskh';

// ============================================================================
// No-Code Agency Account & Integration Hub Contracts
// AES-256-GCM Vault Groups, NAPAS Bank Directory, Step-Up Re-Auth,
// Hot-Reload Runtime Snapshots & Owner/Staff Account Lifecycle DTOs
// ============================================================================

// ----------------------------------------------------------------------------
// 1. Vietnamese NAPAS 247 Bank Directory for Agency VietQR / SePay / PayOS
// ----------------------------------------------------------------------------

export const AgencyNapasBankEntrySchema = z.object({
  code: z.string().min(2).max(16),
  bin: z.string().regex(/^\d{6}$/),
  shortName: z.string().min(2).max(80),
  nameVi: z.string().min(2).max(180),
  aliases: z.array(z.string().min(1).max(64)).default([]),
});
export type AgencyNapasBankEntry = z.infer<typeof AgencyNapasBankEntrySchema>;

export const AGENCY_NAPAS_BANKS: readonly AgencyNapasBankEntry[] = [
  {
    code: 'MB',
    bin: '970422',
    shortName: 'MB Bank',
    nameVi: 'MB Bank (Ngân hàng TMCP Quân đội)',
    aliases: ['MB', 'MBBANK', 'MB BANK', 'QUAN DOI'],
  },
  {
    code: 'VCB',
    bin: '970436',
    shortName: 'Vietcombank',
    nameVi: 'Vietcombank (Ngân hàng TMCP Ngoại thương Việt Nam)',
    aliases: ['VCB', 'VIETCOMBANK', 'NGOAI THUONG'],
  },
  {
    code: 'TCB',
    bin: '970407',
    shortName: 'Techcombank',
    nameVi: 'Techcombank (Ngân hàng TMCP Kỹ thương Việt Nam)',
    aliases: ['TCB', 'TECHCOMBANK', 'KY THUONG'],
  },
  {
    code: 'ACB',
    bin: '970416',
    shortName: 'ACB',
    nameVi: 'ACB (Ngân hàng TMCP Á Châu)',
    aliases: ['ACB', 'ACHAU', 'A CHAU'],
  },
  {
    code: 'BIDV',
    bin: '970418',
    shortName: 'BIDV',
    nameVi: 'BIDV (Ngân hàng TMCP Đầu tư và Phát triển Việt Nam)',
    aliases: ['BIDV', 'BID', 'DAU TU VA PHAT TRIEN'],
  },
  {
    code: 'CTG',
    bin: '970415',
    shortName: 'VietinBank',
    nameVi: 'VietinBank (Ngân hàng TMCP Công thương Việt Nam)',
    aliases: ['CTG', 'ICB', 'VIETINBANK', 'VIETIN', 'CONG THUONG'],
  },
  {
    code: 'VPB',
    bin: '970432',
    shortName: 'VPBank',
    nameVi: 'VPBank (Ngân hàng TMCP Việt Nam Thịnh Vượng)',
    aliases: ['VPB', 'VPBANK', 'VP BANK', 'THINH VUONG'],
  },
  {
    code: 'TPB',
    bin: '970423',
    shortName: 'TPBank',
    nameVi: 'TPBank (Ngân hàng TMCP Tiên Phong)',
    aliases: ['TPB', 'TPBANK', 'TP BANK', 'TIEN PHONG'],
  },
  {
    code: 'STB',
    bin: '970403',
    shortName: 'Sacombank',
    nameVi: 'Sacombank (Ngân hàng TMCP Sài Gòn Thương Tín)',
    aliases: ['STB', 'SACOMBANK', 'SAI GON THUONG TIN'],
  },
  {
    code: 'HDB',
    bin: '970437',
    shortName: 'HDBank',
    nameVi: 'HDBank (Ngân hàng TMCP Phát triển TP.HCM)',
    aliases: ['HDB', 'HDBANK', 'HD BANK'],
  },
  {
    code: 'VIB',
    bin: '970441',
    shortName: 'VIB',
    nameVi: 'VIB (Ngân hàng TMCP Quốc tế Việt Nam)',
    aliases: ['VIB', 'QUOC TE'],
  },
  {
    code: 'MSB',
    bin: '970426',
    shortName: 'MSB',
    nameVi: 'MSB (Ngân hàng TMCP Hàng Hải Việt Nam)',
    aliases: ['MSB', 'MARITIMEBANK', 'MARITIME', 'HANG HAI'],
  },
  {
    code: 'OCB',
    bin: '970448',
    shortName: 'OCB',
    nameVi: 'OCB (Ngân hàng TMCP Phương Đông)',
    aliases: ['OCB', 'PHUONG DONG'],
  },
  {
    code: 'SHB',
    bin: '970443',
    shortName: 'SHB',
    nameVi: 'SHB (Ngân hàng TMCP Sài Gòn - Hà Nội)',
    aliases: ['SHB', 'SAI GON HA NOI'],
  },
] as const;

function normalizeNapasLookupToken(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .replace(/[^A-Za-z0-9]/g, '')
    .toUpperCase();
}

export function findNapasBankByCodeOrBin(
  codeOrBin?: string | null,
): AgencyNapasBankEntry | null {
  if (typeof codeOrBin !== 'string') {
    return null;
  }
  const trimmed = codeOrBin.trim();
  if (!trimmed) {
    return null;
  }

  const digitsOnly = trimmed.replace(/[^0-9]/g, '');
  if (digitsOnly.length === 6 && /^\d{6}$/.test(trimmed)) {
    const byExactBin = AGENCY_NAPAS_BANKS.find((entry) => entry.bin === digitsOnly);
    if (byExactBin) {
      return byExactBin;
    }
  }

  const token = normalizeNapasLookupToken(trimmed);
  if (!token) {
    return null;
  }

  const byCodeOrAlias = AGENCY_NAPAS_BANKS.find(
    (entry) =>
      normalizeNapasLookupToken(entry.code) === token ||
      entry.bin === token ||
      normalizeNapasLookupToken(entry.shortName) === token ||
      entry.aliases.some((alias) => normalizeNapasLookupToken(alias) === token),
  );

  return byCodeOrAlias ?? null;
}

/**
 * Masks any secret string into `••••last4` format (or `null` when empty).
 * Never exposes full short strings (`<= 4` chars return `'••••'`).
 */
export function maskSecretLast4(raw?: string | null): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 4) {
    return '••••';
  }
  return `••••${trimmed.slice(-4)}`;
}

// ----------------------------------------------------------------------------
// 2. Vault Group Enums, Step-Up Policy & Connection Health Modes
// ----------------------------------------------------------------------------

export const AgencySettingGroup = {
  LEGAL_EINVOICE: 'legal_einvoice',
  PAYMENT_BANKING: 'payment_banking',
  SHIPPING_WAREHOUSE: 'shipping_warehouse',
  OMNICHANNEL: 'omnichannel',
  EMAIL_OAUTH: 'email_oauth',
} as const;
export type AgencySettingGroup =
  (typeof AgencySettingGroup)[keyof typeof AgencySettingGroup];
export const AgencySettingGroupSchema = z.enum([
  'legal_einvoice',
  'payment_banking',
  'shipping_warehouse',
  'omnichannel',
  'email_oauth',
]);

export const ALL_AGENCY_SETTING_GROUPS = [
  'legal_einvoice',
  'payment_banking',
  'shipping_warehouse',
  'omnichannel',
  'email_oauth',
] as const;

export const STEP_UP_REQUIRED_SETTING_GROUPS = [
  'legal_einvoice',
  'payment_banking',
  'email_oauth',
] as const;
export type StepUpRequiredSettingGroup = (typeof STEP_UP_REQUIRED_SETTING_GROUPS)[number];

export function isStepUpRequiredForSettingGroup(group: AgencySettingGroup): boolean {
  return (STEP_UP_REQUIRED_SETTING_GROUPS as readonly string[]).includes(group);
}

export const AgencyConnectionHealthMode = {
  LIVE_CONNECTED: 'LIVE_CONNECTED',
  LOCAL_FALLBACK: 'LOCAL_FALLBACK',
  NEEDS_VERIFICATION: 'NEEDS_VERIFICATION',
} as const;
export type AgencyConnectionHealthMode =
  (typeof AgencyConnectionHealthMode)[keyof typeof AgencyConnectionHealthMode];
export const AgencyConnectionHealthModeSchema = z.enum([
  'LIVE_CONNECTED',
  'LOCAL_FALLBACK',
  'NEEDS_VERIFICATION',
]);

export const AgencyEInvoiceProviderSchema = z.enum([
  'SANDBOX_LOCAL',
  'MISA_MEINVOICE',
  'VNPT_INVOICE',
  'VIETTEL_SINVOICE',
]);
export type AgencyEInvoiceProvider = z.infer<typeof AgencyEInvoiceProviderSchema>;

export const AgencyVietQrProviderSchema = z.enum(['sepay', 'payos', 'auto']);
export type AgencyVietQrProvider = z.infer<typeof AgencyVietQrProviderSchema>;

export const AgencyEmailModeSchema = z.enum(['LOCAL_MAILBOX', 'LIVE_SMTP']);
export type AgencyEmailMode = z.infer<typeof AgencyEmailModeSchema>;

export const AgencySmtpPresetSchema = z.enum(['GMAIL', 'MICROSOFT_365', 'CUSTOM']);
export type AgencySmtpPreset = z.infer<typeof AgencySmtpPresetSchema>;

// ----------------------------------------------------------------------------
// 3. Vault Group 1: `legal_einvoice` (Legal Profile, Receipt Header & E-Invoice)
// ----------------------------------------------------------------------------

export const LEGAL_EINVOICE_SECRET_FIELDS = [
  'misaPassword',
  'vnptAcPass',
  'vnptPassword',
  'viettelPassword',
] as const;
export type LegalEinvoiceSecretField = (typeof LEGAL_EINVOICE_SECRET_FIELDS)[number];

export const LegalEinvoiceDisplayConfigSchema = z.object({
  agencyDisplayName: z.string().trim().min(1).max(160).default(BRAND_IDENTITY.fullName),
  sellerLegalName: z
    .string()
    .trim()
    .min(1)
    .max(255)
    .default('CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE'),
  sellerTaxCode: z.string().trim().max(32).default('0109998888'),
  sellerAddress: z
    .string()
    .trim()
    .max(500)
    .default(
      'Số 88 Phố Tràng Tiền, Phường Tràng Tiền, Quận Hoàn Kiếm, Thành phố Hà Nội, Việt Nam',
    ),
  hotlinePhone: z.string().trim().max(32).default('02438882026'),
  billingEmail: z.string().trim().max(255).default('billing@tryvibe.local'),
  defaultVatRatePct: z.coerce.number().int().min(0).max(100).default(8),
  defaultSymbol: z.string().trim().min(1).max(32).default('1C26TTR'),
  einvoiceProvider: AgencyEInvoiceProviderSchema.default('SANDBOX_LOCAL'),
  misaApiUrl: optionalHttpUrlSchema(500).default('https://testapi.meinvoice.vn'),
  misaAppId: z.string().trim().max(255).default(''),
  misaUsername: z.string().trim().max(255).default(''),
  vnptApiUrl: optionalHttpUrlSchema(500).default(''),
  vnptAccount: z.string().trim().max(255).default(''),
  vnptUsername: z.string().trim().max(255).default(''),
  viettelApiUrl: optionalHttpUrlSchema(500).default(
    'https://api-vinvoice.viettel.vn/services/einvoiceapplication/api',
  ),
  viettelUsername: z.string().trim().max(255).default(''),
});
export const AgencyProfileLegalConfigSchema = LegalEinvoiceDisplayConfigSchema;
export type LegalEinvoiceDisplayConfig = z.infer<typeof LegalEinvoiceDisplayConfigSchema>;
export type AgencyProfileLegalConfig = LegalEinvoiceDisplayConfig;

export const UpdateLegalEinvoiceConfigSchema = z.object({
  agencyDisplayName: z.string().trim().min(1).max(160).optional(),
  sellerLegalName: z.string().trim().min(1).max(255).optional(),
  sellerTaxCode: z.string().trim().max(32).optional(),
  sellerAddress: z.string().trim().max(500).optional(),
  hotlinePhone: z.string().trim().max(32).optional(),
  billingEmail: z.string().trim().max(255).optional(),
  defaultVatRatePct: z.coerce.number().int().min(0).max(100).optional(),
  defaultSymbol: z.string().trim().min(1).max(32).optional(),
  einvoiceProvider: AgencyEInvoiceProviderSchema.optional(),
  misaApiUrl: optionalHttpUrlSchema(500).optional(),
  misaAppId: z.string().trim().max(255).optional(),
  misaUsername: z.string().trim().max(255).optional(),
  vnptApiUrl: optionalHttpUrlSchema(500).optional(),
  vnptAccount: z.string().trim().max(255).optional(),
  vnptUsername: z.string().trim().max(255).optional(),
  viettelApiUrl: optionalHttpUrlSchema(500).optional(),
  viettelUsername: z.string().trim().max(255).optional(),
  // Secret inputs (blank/omitted preserves existing secret in vault)
  misaPassword: z.string().max(1024).optional(),
  vnptAcPass: z.string().max(1024).optional(),
  vnptPassword: z.string().max(1024).optional(),
  viettelPassword: z.string().max(1024).optional(),
});
export type UpdateLegalEinvoiceConfigInput = z.infer<typeof UpdateLegalEinvoiceConfigSchema>;

export const LegalEinvoiceRuntimeConfigSchema = LegalEinvoiceDisplayConfigSchema.extend({
  misaPassword: z.string().default(''),
  vnptAcPass: z.string().default(''),
  vnptPassword: z.string().default(''),
  viettelPassword: z.string().default(''),
});
export type LegalEinvoiceRuntimeConfig = z.infer<typeof LegalEinvoiceRuntimeConfigSchema>;

// ----------------------------------------------------------------------------
// 4. Vault Group 2: `payment_banking` (VietQR, SePay, PayOS, VNPay, MoMo)
// ----------------------------------------------------------------------------

export const PAYMENT_BANKING_SECRET_FIELDS = [
  'sepayWebhookApiKey',
  'sepayApiToken',
  'payosApiKey',
  'payosChecksumKey',
  'vnpayHashSecret',
  'momoSecretKey',
] as const;
export type PaymentBankingSecretField = (typeof PAYMENT_BANKING_SECRET_FIELDS)[number];

export const PaymentBankingDisplayConfigSchema = z.object({
  livePaymentEnabled: z.boolean().default(false),
  vietqrProvider: AgencyVietQrProviderSchema.default('sepay'),
  bankCode: z.string().trim().max(32).default('MB'),
  bankBin: z.string().trim().max(16).default('970422'),
  bankAccountNo: z.string().trim().max(64).default('0000000000'),
  bankAccountName: z.string().trim().max(160).default(BRAND_IDENTITY.fullNameUpper),
  sepayOrderPrefix: z.string().trim().max(32).default('TRYVIBE'),
  sepayAutoPollEnabled: z.boolean().default(true),
  payosClientId: z.string().trim().max(255).default(''),
  vnpayEnabled: z.boolean().default(false),
  vnpayTmnCode: z.string().trim().max(128).default(''),
  vnpaySandbox: z.boolean().default(true),
  momoEnabled: z.boolean().default(false),
  momoPartnerCode: z.string().trim().max(128).default(''),
  momoAccessKey: z.string().trim().max(255).default(''),
  momoSandbox: z.boolean().default(true),
});
export const AgencyPaymentBankingConfigSchema = PaymentBankingDisplayConfigSchema;
export type PaymentBankingDisplayConfig = z.infer<typeof PaymentBankingDisplayConfigSchema>;
export type AgencyPaymentBankingConfig = PaymentBankingDisplayConfig;

export const UpdatePaymentBankingConfigSchema = z.object({
  livePaymentEnabled: z.boolean().optional(),
  vietqrProvider: AgencyVietQrProviderSchema.optional(),
  bankCode: z.string().trim().max(32).optional(),
  bankBin: z.string().trim().max(16).optional(),
  bankAccountNo: z.string().trim().max(64).optional(),
  bankAccountName: z.string().trim().max(160).optional(),
  sepayOrderPrefix: z.string().trim().max(32).optional(),
  sepayAutoPollEnabled: z.boolean().optional(),
  payosClientId: z.string().trim().max(255).optional(),
  vnpayEnabled: z.boolean().optional(),
  vnpayTmnCode: z.string().trim().max(128).optional(),
  vnpaySandbox: z.boolean().optional(),
  momoEnabled: z.boolean().optional(),
  momoPartnerCode: z.string().trim().max(128).optional(),
  momoAccessKey: z.string().trim().max(255).optional(),
  momoSandbox: z.boolean().optional(),
  // Secret inputs
  sepayWebhookApiKey: z.string().max(2048).optional(),
  sepayApiToken: z.string().max(2048).optional(),
  payosApiKey: z.string().max(2048).optional(),
  payosChecksumKey: z.string().max(2048).optional(),
  vnpayHashSecret: z.string().max(2048).optional(),
  momoSecretKey: z.string().max(2048).optional(),
});
export type UpdatePaymentBankingConfigInput = z.infer<typeof UpdatePaymentBankingConfigSchema>;

export const PaymentBankingRuntimeConfigSchema = PaymentBankingDisplayConfigSchema.extend({
  sepayWebhookApiKey: z.string().default(''),
  sepayApiToken: z.string().default(''),
  payosApiKey: z.string().default(''),
  payosChecksumKey: z.string().default(''),
  vnpayHashSecret: z.string().default(''),
  momoSecretKey: z.string().default(''),
});
export type PaymentBankingRuntimeConfig = z.infer<typeof PaymentBankingRuntimeConfigSchema>;

// ----------------------------------------------------------------------------
// 5. Vault Group 3: `shipping_warehouse` (Origin Address, GHN, GHTK, AhaMove, VTP)
// ----------------------------------------------------------------------------

export const SHIPPING_WAREHOUSE_SECRET_FIELDS = [
  'ghnToken',
  'ghtkToken',
  'ahamoveToken',
  'viettelpostToken',
] as const;
export type ShippingWarehouseSecretField = (typeof SHIPPING_WAREHOUSE_SECRET_FIELDS)[number];

export const ShippingWarehouseDisplayConfigSchema = z.object({
  originWarehouseName: z.string().trim().max(160).default(BRAND_IDENTITY.fullName),
  originPhone: z.string().trim().max(32).default('02438882026'),
  originAddress: z
    .string()
    .trim()
    .max(500)
    .default('18 Phố Phan Đình Phùng, Phường Quán Thánh, Quận Ba Đình, Hà Nội'),
  originProvinceCode: z.string().trim().max(32).default('01'),
  originProvinceName: z.string().trim().max(120).default('Thành phố Hà Nội'),
  originDistrictCode: z.string().trim().max(32).default('001'),
  originDistrictName: z.string().trim().max(120).default('Quận Ba Đình'),
  originWardCode: z.string().trim().max(32).default('00013'),
  originWardName: z.string().trim().max(120).default('Phường Quán Thánh'),
  ghnEnabled: z.boolean().default(false),
  ghnShopId: z.string().trim().max(64).default(''),
  ghnFromDistrictId: z.coerce.number().int().nonnegative().default(1482),
  ghnFromWardCode: z.string().trim().max(32).default('1A0107'),
  ghnSandbox: z.boolean().default(true),
  ghtkEnabled: z.boolean().default(false),
  ahamoveEnabled: z.boolean().default(false),
  viettelpostEnabled: z.boolean().default(false),
  viettelpostGroupAddressId: z.coerce.number().int().nonnegative().default(10001),
});
export const AgencyShippingWarehouseConfigSchema = ShippingWarehouseDisplayConfigSchema;
export type ShippingWarehouseDisplayConfig = z.infer<
  typeof ShippingWarehouseDisplayConfigSchema
>;
export type AgencyShippingWarehouseConfig = ShippingWarehouseDisplayConfig;

export const UpdateShippingWarehouseConfigSchema = z.object({
  originWarehouseName: z.string().trim().max(160).optional(),
  originPhone: z.string().trim().max(32).optional(),
  originAddress: z.string().trim().max(500).optional(),
  originProvinceCode: z.string().trim().max(32).optional(),
  originProvinceName: z.string().trim().max(120).optional(),
  originDistrictCode: z.string().trim().max(32).optional(),
  originDistrictName: z.string().trim().max(120).optional(),
  originWardCode: z.string().trim().max(32).optional(),
  originWardName: z.string().trim().max(120).optional(),
  ghnEnabled: z.boolean().optional(),
  ghnShopId: z.string().trim().max(64).optional(),
  ghnFromDistrictId: z.coerce.number().int().nonnegative().optional(),
  ghnFromWardCode: z.string().trim().max(32).optional(),
  ghnSandbox: z.boolean().optional(),
  ghtkEnabled: z.boolean().optional(),
  ahamoveEnabled: z.boolean().optional(),
  viettelpostEnabled: z.boolean().optional(),
  viettelpostGroupAddressId: z.coerce.number().int().nonnegative().optional(),
  // Secret inputs
  ghnToken: z.string().max(2048).optional(),
  ghtkToken: z.string().max(2048).optional(),
  ahamoveToken: z.string().max(2048).optional(),
  viettelpostToken: z.string().max(2048).optional(),
});
export type UpdateShippingWarehouseConfigInput = z.infer<
  typeof UpdateShippingWarehouseConfigSchema
>;

export const ShippingWarehouseRuntimeConfigSchema = ShippingWarehouseDisplayConfigSchema.extend({
  ghnToken: z.string().default(''),
  ghtkToken: z.string().default(''),
  ahamoveToken: z.string().default(''),
  viettelpostToken: z.string().default(''),
});
export type ShippingWarehouseRuntimeConfig = z.infer<
  typeof ShippingWarehouseRuntimeConfigSchema
>;

// ----------------------------------------------------------------------------
// 6. Vault Group 4: `omnichannel` (Webhook Base, Zalo ZNS & Live Social Connectors)
// ----------------------------------------------------------------------------

export const OMNICHANNEL_SECRET_FIELDS = [
  'zaloZnsSecretKey',
  'zaloZnsRefreshToken',
  'zaloZnsAccessToken',
] as const;
export type OmnichannelSecretField = (typeof OMNICHANNEL_SECRET_FIELDS)[number];

export const OmnichannelDisplayConfigSchema = z.object({
  publicWebhookBaseUrl: optionalHttpUrlSchema(2048).default('http://localhost:4000'),
  zaloZnsEnabled: z.boolean().default(false),
  zaloZnsAppId: z.string().trim().max(256).default(''),
  zaloZnsTemplateOrderConfirmed: z.string().trim().max(160).default('tmpl_order_confirmed_vi'),
  zaloZnsTemplateOrderShipped: z.string().trim().max(160).default('tmpl_order_shipped_vi'),
  zaloZnsTemplateRmaUpdate: z.string().trim().max(160).default('tmpl_rma_update_vi'),
  connectorsStatus: OmnichannelConnectorsStatusResponseSchema.optional(),
  platformVaultSummaries: z
    .record(ExternalMarketplacePlatformSchema, OmnichannelPlatformVaultDisplaySummarySchema)
    .optional(),
  facebookMessengerSummary: OmnichannelPlatformVaultDisplaySummarySchema.optional(),
  zaloOaSummary: OmnichannelPlatformVaultDisplaySummarySchema.optional(),
  shopeeShopSummary: OmnichannelPlatformVaultDisplaySummarySchema.optional(),
  tiktokShopSummary: OmnichannelPlatformVaultDisplaySummarySchema.optional(),
  configuredConnectorSecrets: z.record(z.boolean()).optional(),
  maskedConnectorHints: z.record(z.string().nullable()).optional(),
});
export const AgencyOmnichannelConfigSchema = OmnichannelDisplayConfigSchema;
export type OmnichannelDisplayConfig = z.infer<typeof OmnichannelDisplayConfigSchema>;
export type AgencyOmnichannelConfig = OmnichannelDisplayConfig;

export const UpdateOmnichannelConfigSchema = z.object({
  publicWebhookBaseUrl: optionalHttpUrlSchema(2048).optional(),
  zaloZnsEnabled: z.boolean().optional(),
  zaloZnsAppId: z.string().trim().max(256).optional(),
  zaloZnsTemplateOrderConfirmed: z.string().trim().max(160).optional(),
  zaloZnsTemplateOrderShipped: z.string().trim().max(160).optional(),
  zaloZnsTemplateRmaUpdate: z.string().trim().max(160).optional(),
  // Secret inputs
  zaloZnsSecretKey: z.string().max(2048).optional(),
  zaloZnsRefreshToken: z.string().max(4096).optional(),
  zaloZnsAccessToken: z.string().max(4096).optional(),
  // Optional nested live social/marketplace connector updates for BFF coordination
  facebookMessenger: UpdateFacebookMessengerConnectorInputSchema.optional(),
  zaloOa: UpdateZaloOaConnectorInputSchema.optional(),
  shopeeShop: UpdateShopeeShopConnectorInputSchema.optional(),
  tiktokShop: UpdateTiktokShopConnectorInputSchema.optional(),
  connectorsUpdate: UpdateOmnichannelConnectorsRequestSchema.optional(),
});
export type UpdateOmnichannelConfigInput = z.infer<typeof UpdateOmnichannelConfigSchema>;

export const OmnichannelRuntimeConfigSchema = OmnichannelDisplayConfigSchema.extend({
  zaloZnsSecretKey: z.string().default(''),
  zaloZnsRefreshToken: z.string().default(''),
  zaloZnsAccessToken: z.string().default(''),
  facebookMessenger: UpdateFacebookMessengerConnectorInputSchema.optional(),
  zaloOa: UpdateZaloOaConnectorInputSchema.optional(),
  shopeeShop: UpdateShopeeShopConnectorInputSchema.optional(),
  tiktokShop: UpdateTiktokShopConnectorInputSchema.optional(),
});
export type OmnichannelRuntimeConfig = z.infer<typeof OmnichannelRuntimeConfigSchema>;

// ----------------------------------------------------------------------------
// 7. Vault Group 5: `email_oauth` (System SMTP / Gmail & Google/GitHub OAuth)
// ----------------------------------------------------------------------------

export const EMAIL_OAUTH_SECRET_FIELDS = [
  'smtpPass',
  'googleClientSecret',
  'githubClientSecret',
] as const;
export type EmailOAuthSecretField = (typeof EMAIL_OAUTH_SECRET_FIELDS)[number];

export const EmailOAuthDisplayConfigSchema = z.object({
  emailMode: AgencyEmailModeSchema.default('LOCAL_MAILBOX'),
  smtpPreset: AgencySmtpPresetSchema.default('GMAIL'),
  smtpHost: z.string().trim().max(255).default('127.0.0.1'),
  smtpPort: z.coerce.number().int().min(1).max(65535).default(1025),
  smtpSecure: z.boolean().default(false),
  smtpUser: z.string().trim().max(255).default(''),
  smtpFromName: z.string().trim().max(160).default(BRAND_IDENTITY.fullName),
  smtpFromEmail: z.string().trim().max(255).default('noreply@tryvibe.local'),
  publicStorefrontUrl: optionalHttpUrlSchema(2048).optional(),
  googleOAuthEnabled: z.boolean().default(false),
  googleClientId: z.string().trim().max(512).default(''),
  githubOAuthEnabled: z.boolean().default(false),
  githubClientId: z.string().trim().max(512).default(''),
  oauthAdminExceptionEmails: z.array(z.string().trim().email().max(255)).max(50).default([]),
});
export const AgencyEmailOAuthConfigSchema = EmailOAuthDisplayConfigSchema;
export type EmailOAuthDisplayConfig = z.infer<typeof EmailOAuthDisplayConfigSchema>;
export type AgencyEmailOAuthConfig = EmailOAuthDisplayConfig;

export const UpdateEmailOAuthConfigSchema = z.object({
  emailMode: AgencyEmailModeSchema.optional(),
  smtpPreset: AgencySmtpPresetSchema.optional(),
  smtpHost: z.string().trim().max(255).optional(),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  smtpSecure: z.boolean().optional(),
  smtpUser: z.string().trim().max(255).optional(),
  smtpFromName: z.string().trim().max(160).optional(),
  smtpFromEmail: z.string().trim().max(255).optional(),
  publicStorefrontUrl: optionalHttpUrlSchema(2048).optional(),
  googleOAuthEnabled: z.boolean().optional(),
  googleClientId: z.string().trim().max(512).optional(),
  githubOAuthEnabled: z.boolean().optional(),
  githubClientId: z.string().trim().max(512).optional(),
  oauthAdminExceptionEmails: z.array(z.string().trim().email().max(255)).max(50).optional(),
  // Secret inputs
  smtpPass: z.string().max(2048).optional(),
  googleClientSecret: z.string().max(2048).optional(),
  githubClientSecret: z.string().max(2048).optional(),
});
export type UpdateEmailOAuthConfigInput = z.infer<typeof UpdateEmailOAuthConfigSchema>;

export const EmailOAuthRuntimeConfigSchema = EmailOAuthDisplayConfigSchema.extend({
  smtpPass: z.string().default(''),
  googleClientSecret: z.string().default(''),
  githubClientSecret: z.string().default(''),
});
export type EmailOAuthRuntimeConfig = z.infer<typeof EmailOAuthRuntimeConfigSchema>;

export const AGENCY_GROUP_SECRET_FIELDS: Readonly<
  Record<AgencySettingGroup, readonly string[]>
> = {
  legal_einvoice: LEGAL_EINVOICE_SECRET_FIELDS,
  payment_banking: PAYMENT_BANKING_SECRET_FIELDS,
  shipping_warehouse: SHIPPING_WAREHOUSE_SECRET_FIELDS,
  omnichannel: OMNICHANNEL_SECRET_FIELDS,
  email_oauth: EMAIL_OAUTH_SECRET_FIELDS,
} as const;

// ----------------------------------------------------------------------------
// 8. Masked Admin Overview, Update Envelopes, Integration Probes & Runtime Snapshot
// ----------------------------------------------------------------------------

const AgencyGroupMaskedMetaSchema = z.object({
  group: AgencySettingGroupSchema,
  healthMode: AgencyConnectionHealthModeSchema,
  stepUpRequired: z.boolean(),
  persistedInVault: z.boolean(),
  configuredSecrets: z.record(z.boolean()),
  maskedHints: z.record(z.string().nullable()),
  lastVerifiedAt: z.string().nullable(),
  lastVerifyOk: z.boolean().nullable(),
  updatedByEmail: z.string().nullable(),
  versionSeq: z.number().int().nonnegative(),
  updatedAt: z.string().nullable(),
});

export function createTypedAgencyGroupMaskedStateSchema<S extends z.ZodTypeAny>(
  displaySchema: S,
) {
  return AgencyGroupMaskedMetaSchema.extend({
    display: displaySchema,
  });
}

export const AgencyGroupMaskedStateSchema = AgencyGroupMaskedMetaSchema.extend({
  display: z.record(z.unknown()),
});
export type AgencyGroupMaskedState<TDisplay = Record<string, unknown>> = Omit<
  z.infer<typeof AgencyGroupMaskedMetaSchema>,
  'display'
> & {
  display: TDisplay;
};

export const AgencySettingsOverviewResponseSchema = z.object({
  groups: z.object({
    legal_einvoice: createTypedAgencyGroupMaskedStateSchema(LegalEinvoiceDisplayConfigSchema),
    payment_banking: createTypedAgencyGroupMaskedStateSchema(PaymentBankingDisplayConfigSchema),
    shipping_warehouse: createTypedAgencyGroupMaskedStateSchema(
      ShippingWarehouseDisplayConfigSchema,
    ),
    omnichannel: createTypedAgencyGroupMaskedStateSchema(OmnichannelDisplayConfigSchema),
    email_oauth: createTypedAgencyGroupMaskedStateSchema(EmailOAuthDisplayConfigSchema),
  }),
  napasBanks: z.array(AgencyNapasBankEntrySchema),
  generatedAt: z.string(),
});
export type AgencySettingsOverviewResponse = z.infer<
  typeof AgencySettingsOverviewResponseSchema
>;

export const UpdateAgencySettingsGroupRequestSchema = z.object({
  currentPassword: z.string().min(1).max(128).optional(),
  otpCode: z.string().trim().min(4).max(16).optional(),
  otpMethod: z.enum(['EMAIL_OTP', 'TOTP']).optional(),
  skipLiveVerify: z.boolean().optional().default(false),
  clearSecretFields: z.array(z.string().trim().min(1).max(128)).max(30).optional().default([]),
  payload: z.record(z.unknown()),
});
export type UpdateAgencySettingsGroupRequest = z.infer<
  typeof UpdateAgencySettingsGroupRequestSchema
>;

export const PublicAgencyProfileResponseSchema = z.object({
  agencyDisplayName: z.string().min(1),
  sellerLegalName: z.string().min(1),
  sellerTaxCode: z.string(),
  sellerAddress: z.string(),
  hotlinePhone: z.string(),
  billingEmail: z.string(),
  updatedAt: z.string().nullable().optional(),
});
export type PublicAgencyProfileResponse = z.infer<typeof PublicAgencyProfileResponseSchema>;

export const TestAgencyIntegrationRequestSchema = z.object({
  group: AgencySettingGroupSchema.optional(),
  category: AgencySettingGroupSchema.optional(),
  provider: z.string().trim().min(1).max(64).optional(),
  recipientEmail: z.string().trim().email().max(255).optional(),
  amountVnd: z.coerce.number().int().positive().max(500_000_000).optional(),
  candidatePayload: z.record(z.unknown()).optional(),
});
export type TestAgencyIntegrationRequest = z.infer<typeof TestAgencyIntegrationRequestSchema>;

export const TestAgencyIntegrationResponseSchema = z.object({
  group: AgencySettingGroupSchema,
  provider: z.string().min(1),
  ok: z.boolean(),
  latencyMs: z.number().nonnegative(),
  summaryVi: z.string().min(1),
  checkedAt: z.string(),
  errorCode: z.string().nullable().optional(),
  errorDetail: z.string().nullable().optional(),
  previewPayload: z.record(z.unknown()).nullable().optional(),
});
export type TestAgencyIntegrationResponse = z.infer<typeof TestAgencyIntegrationResponseSchema>;

export const DecryptedAgencyRuntimeSnapshotSchema = z.object({
  legal_einvoice: LegalEinvoiceRuntimeConfigSchema,
  payment_banking: PaymentBankingRuntimeConfigSchema,
  shipping_warehouse: ShippingWarehouseRuntimeConfigSchema,
  omnichannel: OmnichannelRuntimeConfigSchema,
  email_oauth: EmailOAuthRuntimeConfigSchema,
  versions: z.record(AgencySettingGroupSchema, z.number().int().nonnegative()).optional(),
  generatedAt: z.string(),
});
export type DecryptedAgencyRuntimeSnapshot = z.infer<
  typeof DecryptedAgencyRuntimeSnapshotSchema
>;

export const InternalVerifyStepUpRequestSchema = z.object({
  userId: z.string().trim().min(1),
  currentPassword: z.string().min(1).max(128),
});
export type InternalVerifyStepUpRequest = z.infer<typeof InternalVerifyStepUpRequestSchema>;

export const InternalVerifyStepUpResponseSchema = z.object({
  verified: z.boolean(),
  userId: z.string().min(1),
  verifiedAt: z.string(),
});
export type InternalVerifyStepUpResponse = z.infer<typeof InternalVerifyStepUpResponseSchema>;

export const InternalMarkAgencyGroupVerifiedRequestSchema = z.object({
  ok: z.boolean(),
});
export type InternalMarkAgencyGroupVerifiedRequest = z.infer<
  typeof InternalMarkAgencyGroupVerifiedRequestSchema
>;

// ----------------------------------------------------------------------------
// 9. Owner First-Run Activation, Emergency Recovery & Staff Credential Lifecycle
// ----------------------------------------------------------------------------

export const FirstRunStatusResponseSchema = z.object({
  needsOwnerSetup: z.boolean(),
  ownerClaimed: z.boolean().optional(),
  agencyDisplayName: z.string().min(1),
});
export type FirstRunStatusResponse = z.infer<typeof FirstRunStatusResponseSchema>;

export const FirstRunClaimOwnerRequestSchema = z.object({
  fullName: z.string().trim().min(1).max(140),
  email: z.string().trim().email().max(255),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
  password: z.string().min(8).max(128),
  agencyDisplayName: z.string().trim().min(1).max(160).optional(),
  sellerLegalName: z.string().trim().min(1).max(255).optional(),
  agencyLegalName: z.string().trim().min(1).max(255).optional(),
});
export type FirstRunClaimOwnerRequest = z.infer<typeof FirstRunClaimOwnerRequestSchema>;

export const FirstRunClaimOwnerResponseSchema = z.object({
  session: LoginResponseSchema,
  emergencyRecoveryCodes: z.array(z.string().min(6)).length(8),
});
export type FirstRunClaimOwnerResponse = z.infer<typeof FirstRunClaimOwnerResponseSchema>;

export const EmergencyRecoveryResetPasswordRequestSchema = z.object({
  email: z.string().trim().email().max(255),
  recoveryCode: z.string().trim().min(6).max(32),
  newPassword: z.string().min(8).max(128),
});
export type EmergencyRecoveryResetPasswordRequest = z.infer<
  typeof EmergencyRecoveryResetPasswordRequestSchema
>;

export const EmergencyRecoveryResetPasswordResponseSchema = z.object({
  reset: z.boolean(),
  remainingRecoveryCodes: z.number().int().nonnegative(),
  message: z.string(),
});
export type EmergencyRecoveryResetPasswordResponse = z.infer<
  typeof EmergencyRecoveryResetPasswordResponseSchema
>;

export const RegenerateRecoveryCodesRequestSchema = z.object({
  currentPassword: z.string().min(1).max(128),
});
export type RegenerateRecoveryCodesRequest = z.infer<
  typeof RegenerateRecoveryCodesRequestSchema
>;

export const RegenerateRecoveryCodesResponseSchema = z.object({
  emergencyRecoveryCodes: z.array(z.string().min(6)).length(8),
  generatedAt: z.string(),
});
export type RegenerateRecoveryCodesResponse = z.infer<
  typeof RegenerateRecoveryCodesResponseSchema
>;

export const UpdateMyAccountProfileRequestSchema = z.object({
  fullName: z.string().trim().min(1).max(140).optional(),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
  email: z.string().trim().email().max(255).optional(),
  currentPassword: z.string().min(1).max(128).optional(),
});
export type UpdateMyAccountProfileRequest = z.infer<
  typeof UpdateMyAccountProfileRequestSchema
>;

export const AdminResetStaffPasswordRequestSchema = z.object({
  temporaryPassword: z.string().trim().min(8).max(128).optional(),
  forceChangeOnNextLogin: z.boolean().optional().default(true),
});
export type AdminResetStaffPasswordRequest = z.infer<
  typeof AdminResetStaffPasswordRequestSchema
>;

export const AdminResetStaffPasswordResponseSchema = z.object({
  userId: z.string().min(1),
  temporaryPassword: z.string().min(8),
  autoGenerated: z.boolean(),
  mustChangePassword: z.boolean(),
  revokedSessionsCount: z.number().int().nonnegative(),
  resetAt: z.string(),
  user: UserSummaryDtoSchema,
});
export type AdminResetStaffPasswordResponse = z.infer<
  typeof AdminResetStaffPasswordResponseSchema
>;

export const AdminUpdateStaffProfileRequestSchema = z.object({
  fullName: z.string().trim().min(1).max(140).optional(),
  email: z.string().trim().email().max(255).optional(),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
});
export const AdminUpdateStaffContactRequestSchema = AdminUpdateStaffProfileRequestSchema;
export type AdminUpdateStaffProfileRequest = z.infer<
  typeof AdminUpdateStaffProfileRequestSchema
>;
export type AdminUpdateStaffContactRequest = AdminUpdateStaffProfileRequest;
