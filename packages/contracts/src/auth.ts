import { z } from 'zod';
import { PermissionSchema, Role, RoleSchema } from './rbac';

export const UserStatus = {
  ACTIVE: 'ACTIVE',
  LOCKED: 'LOCKED',
  PENDING: 'PENDING',
} as const;
export type UserStatus = (typeof UserStatus)[keyof typeof UserStatus];
export const UserStatusSchema = z.enum([UserStatus.ACTIVE, UserStatus.LOCKED, UserStatus.PENDING]);

export const YAME_MIN_ONLINE_ORDER_VND = 50_000 as const;
export const YAME_FREESHIP_THRESHOLD_VND = 50_000 as const;

export const YAME_LOYALTY_TIERS = [
  'SLEEPING',
  'MEMBER',
  'SILVER',
  'GOLD',
  'PLATINUM',
  'DIAMOND',
] as const;

export const LoyaltyTier = {
  SLEEPING: 'SLEEPING',
  MEMBER: 'MEMBER',
  /** @deprecated Legacy alias coerced to `MEMBER` for smooth Stage 2 DB/service migration. */
  BRONZE: 'MEMBER',
  SILVER: 'SILVER',
  GOLD: 'GOLD',
  PLATINUM: 'PLATINUM',
  DIAMOND: 'DIAMOND',
} as const;
export type LoyaltyTier = (typeof YAME_LOYALTY_TIERS)[number];

const BaseLoyaltyTierSchema = z.enum(YAME_LOYALTY_TIERS);

export const normalizeLoyaltyTier = (raw: unknown): LoyaltyTier => {
  const u = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (u === 'BRONZE') return LoyaltyTier.MEMBER;
  return (YAME_LOYALTY_TIERS as readonly string[]).includes(u) ? (u as LoyaltyTier) : LoyaltyTier.MEMBER;
};

export const LoyaltyTierSchema = z.preprocess(
  (val) => (typeof val === 'string' && val.trim().toUpperCase() === 'BRONZE' ? 'MEMBER' : val),
  BaseLoyaltyTierSchema,
);

export const computeYaMeVipDiscountPct = (lifetimeSpendVnd: number): number => {
  const safe = Number.isFinite(lifetimeSpendVnd) ? Math.max(0, lifetimeSpendVnd) : 0;
  return Math.min(15, 5 + Math.floor(safe / 1_000_000));
};

export const resolveYaMeRolling12mTier = (rolling12mSpendVnd: number): LoyaltyTier => {
  const s = Number.isFinite(rolling12mSpendVnd) ? rolling12mSpendVnd : 0;
  return s >= 20e6 ? 'DIAMOND' : s >= 10e6 ? 'PLATINUM' : s >= 5e6 ? 'GOLD'
    : s >= 1e6 ? 'SILVER' : s > 0 ? 'MEMBER' : 'SLEEPING';
};

export const TwoFactorMethod = {
  TOTP: 'TOTP',
  EMAIL_OTP: 'EMAIL_OTP',
} as const;
export type TwoFactorMethod = (typeof TwoFactorMethod)[keyof typeof TwoFactorMethod];
export const TwoFactorMethodSchema = z.enum([TwoFactorMethod.TOTP, TwoFactorMethod.EMAIL_OTP]);

export const FitPreference = {
  SLIM: 'SLIM',
  REGULAR: 'REGULAR',
  RELAXED: 'RELAXED',
} as const;
export type FitPreference = (typeof FitPreference)[keyof typeof FitPreference];
export const FitPreferenceSchema = z.enum([
  FitPreference.SLIM,
  FitPreference.REGULAR,
  FitPreference.RELAXED,
]);

export const AuditActorType = {
  USER: 'USER',
  AI_COPILOT: 'AI_COPILOT',
  SYSTEM: 'SYSTEM',
} as const;
export type AuditActorType = (typeof AuditActorType)[keyof typeof AuditActorType];
export const AuditActorTypeSchema = z.enum([
  AuditActorType.USER,
  AuditActorType.AI_COPILOT,
  AuditActorType.SYSTEM,
]);

export const MFA_REQUIRED_ROLES: readonly Role[] = [
  Role.SUPER_ADMIN,
  Role.WAREHOUSE_MANAGER,
  Role.SUPPLIER,
] as const;

export function isMfaRequiredForRoles(roles: readonly Role[] | Role): boolean {
  const roleList: readonly Role[] = typeof roles === 'string' ? [roles] : roles;
  return roleList.some((role) => MFA_REQUIRED_ROLES.includes(role));
}

export const JwtAccessPayloadSchema = z.object({
  sub: z.string().min(1),
  email: z.string().email(),
  roles: z.array(RoleSchema),
  permissions: z.array(PermissionSchema),
  permissionVersion: z.number().int().nonnegative(),
  mfaVerified: z.boolean(),
  mfaRequired: z.boolean().default(false),
  supplierId: z.string().min(1).nullable(),
  loyaltyTier: LoyaltyTierSchema,
  jti: z.string().min(1),
  iat: z.number().int(),
  exp: z.number().int(),
});
// Keep mfaRequired optional on the TS type for backward compatibility with legacy mock/literal callers; schema defaults missing values to false.
export type JwtAccessPayload = Omit<z.infer<typeof JwtAccessPayloadSchema>, 'mfaRequired'> & {
  mfaRequired?: boolean;
};

export const AuthProvider = {
  LOCAL: 'LOCAL',
  GOOGLE: 'GOOGLE',
  GITHUB: 'GITHUB',
} as const;
export type AuthProvider = (typeof AuthProvider)[keyof typeof AuthProvider];
export const AuthProviderSchema = z.enum([
  AuthProvider.LOCAL,
  AuthProvider.GOOGLE,
  AuthProvider.GITHUB,
]);

export const OAuthProvider = {
  GOOGLE: 'GOOGLE',
  GITHUB: 'GITHUB',
} as const;
export type OAuthProvider = (typeof OAuthProvider)[keyof typeof OAuthProvider];
export const OAuthProviderSchema = z.enum([OAuthProvider.GOOGLE, OAuthProvider.GITHUB]);

export const OAuthPortal = {
  STOREFRONT: 'storefront',
  ADMIN: 'admin',
  PARTNER: 'partner',
} as const;
export type OAuthPortal = (typeof OAuthPortal)[keyof typeof OAuthPortal];
export const OAuthPortalSchema = z.enum([
  OAuthPortal.STOREFRONT,
  OAuthPortal.ADMIN,
  OAuthPortal.PARTNER,
]);

export const OAuthProviderPublicStatusSchema = z.object({
  enabled: z.boolean(),
  callbackUrl: z.string(),
});
export type OAuthProviderPublicStatus = z.infer<typeof OAuthProviderPublicStatusSchema>;

export const OAuthProvidersStatusResponseSchema = z.object({
  google: OAuthProviderPublicStatusSchema,
  github: OAuthProviderPublicStatusSchema,
  adminExceptionConfigured: z.boolean(),
  partnerExceptionConfigured: z.boolean().optional(),
});
export type OAuthProvidersStatusResponse = z.infer<typeof OAuthProvidersStatusResponseSchema>;

export const OAuthExchangeRequestSchema = z.object({
  ticket: z.string().trim().min(16).max(256),
});
export type OAuthExchangeRequest = z.infer<typeof OAuthExchangeRequestSchema>;

export const UserSummaryDtoSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  fullName: z.string().min(1),
  phone: z.string().nullable().optional(),
  avatarUrl: z.string().nullable().optional(),
  authProvider: AuthProviderSchema.optional(),
  status: UserStatusSchema,
  roles: z.array(RoleSchema),
  permissions: z.array(PermissionSchema),
  permissionVersion: z.number().int().nonnegative(),
  mfaEnabled: z.boolean(),
  mfaVerified: z.boolean().optional(),
  mustChangePassword: z.boolean().optional(),
  supplierId: z.string().nullable(),
  loyaltyTier: LoyaltyTierSchema,
  createdAt: z.string(),
  updatedAt: z.string().optional(),
});
export const UserSummarySchema = UserSummaryDtoSchema;
export type UserSummaryDto = z.infer<typeof UserSummaryDtoSchema>;
export type UserSummary = UserSummaryDto;

export const RegisterRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(8).max(128),
  fullName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(8).max(20).optional(),
});
export type RegisterRequest = z.infer<typeof RegisterRequestSchema>;

export const LoginRequestSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1).max(128),
  totpCode: z.string().trim().min(4).max(16).optional(),
});
export type LoginRequest = z.infer<typeof LoginRequestSchema>;

export const LoginResponseSchema = z.object({
  accessToken: z.string().min(1),
  csrfToken: z.string().min(1),
  refreshToken: z.string().min(16).optional(),
  mfaRequired: z.boolean(),
  user: UserSummaryDtoSchema,
});
export type LoginResponse = z.infer<typeof LoginResponseSchema>;

export const RefreshResponseSchema = z.object({
  accessToken: z.string().min(1),
  csrfToken: z.string().min(1),
  refreshToken: z.string().min(16).optional(),
  mfaRequired: z.boolean().optional(),
  user: UserSummaryDtoSchema.optional(),
});
export type RefreshResponse = z.infer<typeof RefreshResponseSchema>;

export const TotpSetupResponseSchema = z.object({
  secret: z.string().min(1),
  otpauthUri: z.string().min(1),
  qrSvgDataUrl: z.string().min(1),
  recoveryCodes: z.array(z.string().min(1)).min(1),
});
export type TotpSetupResponse = z.infer<typeof TotpSetupResponseSchema>;

export const TwoFactorVerifyRequestSchema = z.object({
  method: TwoFactorMethodSchema,
  code: z.string().trim().min(4).max(32),
});
export type TwoFactorVerifyRequest = z.infer<typeof TwoFactorVerifyRequestSchema>;

export const EmailOtpSendRequestSchema = z.object({
  email: z.string().trim().email().optional(),
  purpose: z.enum(['MFA_LOGIN', 'VERIFY_EMAIL', 'STEP_UP']).default('MFA_LOGIN'),
});
export type EmailOtpSendRequest = z.infer<typeof EmailOtpSendRequestSchema>;

export const CustomerBodyProfileDtoSchema = z.object({
  userId: z.string().min(1).optional(),
  heightCm: z.number().min(120).max(230),
  weightKg: z.number().min(25).max(200),
  chestCm: z.number().min(50).max(180).nullable().optional(),
  bustCm: z.number().min(50).max(180).nullable().optional(),
  waistCm: z.number().min(40).max(170).nullable().optional(),
  hipCm: z.number().min(50).max(190).nullable().optional(),
  shoulderCm: z.number().min(28).max(70).nullable().optional(),
  footLengthCm: z.number().min(18).max(33).nullable().optional(),
  fitPreference: FitPreferenceSchema,
  updatedAt: z.string(),
});
export type CustomerBodyProfileDto = z.infer<typeof CustomerBodyProfileDtoSchema>;

export const UpdateBodyProfileRequestSchema = z.object({
  heightCm: z.number().min(120).max(230),
  weightKg: z.number().min(25).max(200),
  chestCm: z.number().min(50).max(180).nullable().optional(),
  bustCm: z.number().min(50).max(180).nullable().optional(),
  waistCm: z.number().min(40).max(170).nullable().optional(),
  hipCm: z.number().min(50).max(190).nullable().optional(),
  shoulderCm: z.number().min(28).max(70).nullable().optional(),
  footLengthCm: z.number().min(18).max(33).nullable().optional(),
  fitPreference: FitPreferenceSchema.default(FitPreference.REGULAR),
});
export type UpdateBodyProfileRequest = z.infer<typeof UpdateBodyProfileRequestSchema>;

export const CustomerAddressDtoSchema = z.object({
  id: z.string().min(1),
  userId: z.string().min(1),
  recipientName: z.string().min(1),
  phone: z.string().min(8).max(20),
  provinceCode: z.string().min(1),
  provinceName: z.string().min(1),
  districtCode: z.string().min(1),
  districtName: z.string().min(1),
  wardCode: z.string().min(1),
  wardName: z.string().min(1),
  streetLine: z.string().min(1),
  isDefault: z.boolean(),
  createdAt: z.string().optional(),
  updatedAt: z.string().optional(),
});
export type CustomerAddressDto = z.infer<typeof CustomerAddressDtoSchema>;

export const CreateCustomerAddressSchema = z.object({
  recipientName: z.string().trim().min(1).max(120),
  phone: z.string().trim().min(8).max(20),
  provinceCode: z.string().trim().min(1).max(32),
  provinceName: z.string().trim().min(1).max(120),
  districtCode: z.string().trim().min(1).max(32),
  districtName: z.string().trim().min(1).max(120),
  wardCode: z.string().trim().min(1).max(32),
  wardName: z.string().trim().min(1).max(120),
  streetLine: z.string().trim().min(1).max(255),
  isDefault: z.boolean().default(false),
});
export type CreateCustomerAddressRequest = z.infer<typeof CreateCustomerAddressSchema>;

export const UpdateCustomerAddressSchema = CreateCustomerAddressSchema.partial();
export type UpdateCustomerAddressRequest = z.infer<typeof UpdateCustomerAddressSchema>;

export const TryOnQuotaDtoSchema = z.object({
  userId: z.string().min(1),
  loyaltyTier: LoyaltyTierSchema,
  dailyLimit: z.number().int().nonnegative(),
  usedToday: z.number().int().nonnegative(),
  remainingToday: z.number().int().nonnegative(),
  resetAt: z.string(),
});
export type TryOnQuotaDto = z.infer<typeof TryOnQuotaDtoSchema>;

export const UpdateUserRolesSchema = z.object({
  roles: z.array(RoleSchema).min(1),
  supplierId: z.string().min(1).nullable().optional(),
});
export type UpdateUserRolesRequest = z.infer<typeof UpdateUserRolesSchema>;

export const UpdateUserStatusSchema = z.object({
  status: UserStatusSchema,
  reason: z.string().max(300).optional(),
});
export type UpdateUserStatusRequest = z.infer<typeof UpdateUserStatusSchema>;

export const RoleWithPermissionsDtoSchema = z.object({
  role: RoleSchema,
  permissions: z.array(PermissionSchema),
  description: z.string().optional(),
});
export type RoleWithPermissionsDto = z.infer<typeof RoleWithPermissionsDtoSchema>;

export const UpdateRolePermissionsSchema = z.object({
  permissions: z.array(PermissionSchema),
});
export type UpdateRolePermissionsRequest = z.infer<typeof UpdateRolePermissionsSchema>;

export const AuditLogDtoSchema = z.object({
  id: z.string().min(1),
  actorId: z.string().nullable(),
  actorEmail: z.string().nullable().optional(),
  actorType: AuditActorTypeSchema,
  action: z.string().min(1),
  resourceType: z.string().min(1),
  resourceId: z.string().nullable(),
  correlationId: z.string().nullable(),
  ipAddress: z.string().nullable().optional(),
  beforeJsonb: z.record(z.unknown()).nullable().optional(),
  afterJsonb: z.record(z.unknown()).nullable().optional(),
  metadata: z.record(z.unknown()),
  chainSeq: z.number().int().nonnegative().nullable().optional(),
  prevHash: z.string().nullable().optional(),
  entryHash: z.string().nullable().optional(),
  hashVersion: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.string(),
});
export const AuditLogSchema = AuditLogDtoSchema;
export type AuditLogDto = z.infer<typeof AuditLogDtoSchema>;

export const AuditChainVerifyResultSchema = z.object({
  valid: z.boolean(),
  checkedCount: z.number().int().nonnegative(),
  legacyUnchainedCount: z.number().int().nonnegative(),
  headSeq: z.number().int().nonnegative(),
  headHash: z.string(),
  firstBrokenSeq: z.number().int().nonnegative().nullable(),
  firstBrokenId: z.string().nullable(),
  brokenReason: z.string().nullable(),
  verifiedAt: z.string(),
});
export type AuditChainVerifyResultDto = z.infer<typeof AuditChainVerifyResultSchema>;
export type AuditChainVerifyResult = AuditChainVerifyResultDto;

export const CreateAuditLogInputSchema = z.object({
  actorId: z.string().nullable().optional(),
  actorEmail: z.string().nullable().optional(),
  actorType: AuditActorTypeSchema,
  action: z.string().min(1),
  resourceType: z.string().min(1),
  resourceId: z.string().nullable().optional(),
  correlationId: z.string().nullable().optional(),
  ipAddress: z.string().nullable().optional(),
  beforeJsonb: z.record(z.unknown()).nullable().optional(),
  afterJsonb: z.record(z.unknown()).nullable().optional(),
  metadata: z.record(z.unknown()).default({}),
});
export type CreateAuditLogInput = z.infer<typeof CreateAuditLogInputSchema>;

// ----------------------------------------------------------------------------
// Stage P2.1: IAM Create User, Reset 2FA, Paginated Audit Logs & CRM Customers
// ----------------------------------------------------------------------------

export const AdminCreateUserDtoSchema = z.object({
  email: z.string().trim().email(),
  fullName: z.string().trim().min(1).max(140),
  password: z.string().min(8).max(128),
  roles: z.array(RoleSchema).min(1),
  supplierId: z.string().min(1).nullable().optional(),
  phone: z.string().trim().min(8).max(24).nullable().optional(),
  status: UserStatusSchema.default(UserStatus.ACTIVE),
});
export type AdminCreateUserRequest = z.infer<typeof AdminCreateUserDtoSchema>;
export type AdminCreateUserDto = AdminCreateUserRequest;

export const AdminReset2FaResultDtoSchema = z.object({
  userId: z.string().min(1),
  mfaEnabled: z.boolean(),
  revokedSessions: z.boolean().optional(),
  resetAt: z.string(),
});
export type AdminReset2FaResultDto = z.infer<typeof AdminReset2FaResultDtoSchema>;

export const AuditLogQuerySchema = z.object({
  page: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().positive().max(200).optional(),
  action: z.string().trim().optional(),
  actor: z.string().trim().optional(),
  resourceType: z.string().trim().optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
});
export type AuditLogQuery = z.infer<typeof AuditLogQuerySchema>;

export const PaginatedAuditLogsDtoSchema = z.object({
  items: z.array(AuditLogDtoSchema),
  pagination: z.object({
    page: z.number().int().positive(),
    limit: z.number().int().positive(),
    total: z.number().int().nonnegative(),
    totalPages: z.number().int().nonnegative(),
  }),
});
export type PaginatedAuditLogsDto = z.infer<typeof PaginatedAuditLogsDtoSchema>;

export const AdminCustomerSummaryDtoSchema = z.object({
  id: z.string().min(1),
  email: z.string().email(),
  fullName: z.string().min(1),
  phone: z.string().nullable().optional(),
  vipTier: LoyaltyTierSchema,
  loyaltyTier: LoyaltyTierSchema,
  vipDiscountPct: z.number().int().min(5).max(15).optional(),
  lifetimeSpendVnd: z.number().int().nonnegative().optional(),
  rolling12mSpendVnd: z.number().int().nonnegative().optional(),
  vipBarcode: z.string().nullable().optional(),
  tryOnQuotaRemaining: z.number().int().nonnegative(),
  tryOnDailyLimit: z.number().int().nonnegative(),
  codTrustScore: z.number().min(0).max(100),
  isActive: z.boolean(),
  status: UserStatusSchema,
  orderCount: z.number().int().nonnegative().optional(),
  rmaCount: z.number().int().nonnegative().optional(),
  createdAt: z.string(),
});
export type AdminCustomerSummaryDto = z.infer<typeof AdminCustomerSummaryDtoSchema>;

export const MarketingAuditAction = {
  FORCE_DELETE_ACTIVE_ASSET: 'FORCE_DELETE_ACTIVE_ASSET',
  PROMOTION_HITL_APPROVED: 'PROMOTION_HITL_APPROVED',
  CAMPAIGN_KILL_SWITCH: 'CAMPAIGN_KILL_SWITCH',
  KOL_SETTLEMENT_PAID: 'KOL_SETTLEMENT_PAID',
} as const;
export type MarketingAuditAction =
  (typeof MarketingAuditAction)[keyof typeof MarketingAuditAction];
export const MarketingAuditActionSchema = z.enum([
  MarketingAuditAction.FORCE_DELETE_ACTIVE_ASSET,
  MarketingAuditAction.PROMOTION_HITL_APPROVED,
  MarketingAuditAction.CAMPAIGN_KILL_SWITCH,
  MarketingAuditAction.KOL_SETTLEMENT_PAID,
]);

export const GrantKolVipPerkInputSchema = z.object({
  affiliateId: z.string().min(1),
  affiliateCode: z.string().trim().min(1).max(64),
  grantDiamondTier: z.boolean().default(true),
  bonusTryonDailyLimit: z.coerce.number().int().min(0).max(200).optional(),
  note: z.string().max(500).optional(),
});
export type GrantKolVipPerkInput = z.infer<typeof GrantKolVipPerkInputSchema>;

export const GrantKolVipPerkResultSchema = z.object({
  userId: z.string().min(1),
  affiliateId: z.string().min(1),
  previousLoyaltyTier: LoyaltyTierSchema,
  currentLoyaltyTier: LoyaltyTierSchema,
  tryOnDailyLimit: z.number().int().nonnegative(),
  grantedAt: z.string(),
});
export type GrantKolVipPerkResult = z.infer<typeof GrantKolVipPerkResultSchema>;
