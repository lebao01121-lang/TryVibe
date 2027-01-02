import * as crypto from 'node:crypto';
import { HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  ALL_PERMISSIONS,
  ALL_ROLES,
  AuditActorType,
  AuthProvider,
  BRAND_IDENTITY,
  ErrorCode,
  HTTP_HEADERS,
  isLoginAllowedForRoles,
  isMfaRequiredForRoles,
  isMobileClientPlatform,
  LoyaltyTier,
  Role,
  UserStatus,
  type AuthProvider as AuthProviderValue,
  type EmergencyRecoveryResetPasswordRequest,
  type EmergencyRecoveryResetPasswordResponse,
  type FirstRunClaimOwnerRequest,
  type FirstRunClaimOwnerResponse,
  type FirstRunStatusResponse,
  type InternalVerifyStepUpResponse,
  type JwtAccessPayload,
  type LoginRequest,
  type LoginResponse,
  type LoyaltyTier as LoyaltyTierValue,
  type Permission,
  type PublicAgencyProfileResponse,
  type RefreshResponse,
  type RegenerateRecoveryCodesResponse,
  type RegisterRequest,
  type TotpSetupResponse,
  type UpdateAgencySettingsGroupRequest,
  type UpdateMyAccountProfileRequest,
  type UserStatus as UserStatusValue,
  type UserSummaryDto,
} from '@atelier/contracts';
import {
  resolveReachableStorefrontBaseUrl,
  type AtelierDbExecutor,
} from '@atelier/db-client';
import {
  ApiDomainException,
  extractBearerToken,
  extractClientIp,
  extractCookieFromRequest,
  getCorrelationIdFromRequest,
  isHttpsRequest,
} from '../common/api-exception';
import {
  AUTH_CONFIG_TOKEN,
  isProductionRuntime,
  type AuthCustomerConfig,
} from '../config/env';
import {
  constantTimeEqualString,
  generateCsrfToken,
  generateOpaqueToken,
  JwksService,
  sha256Hex,
} from '../crypto/jwks.service';
import { hashPassword, verifyPassword } from '../crypto/password';
import {
  buildOtpAuthUri,
  buildQrSvgDataUrl,
  decryptTotpSecret,
  encryptTotpSecret,
  generateEmergencyRecoveryCodes,
  generateNumericOtp,
  generateRecoveryCodes,
  generateTotpSecret,
  normalizeRecoveryCode,
  verifyTotpCodeWithStep,
  type StoredRecoveryCode,
} from '../crypto/totp';
import { deterministicReferralCode, getDailyTryOnLimitForTier } from '../db/auth-helpers';
import { syncRbacRolesAndPermissions } from '../db/bootstrap';
import { DatabaseService } from '../infra/database.service';
import { MailService, maskClientIpForSecurityEmail } from '../infra/mail.service';
import { AuthRedisService } from '../infra/redis.service';
import { AuditService } from './audit.service';

export const REFRESH_COOKIE_NAME = 'atelier_refresh_token';
export const CSRF_COOKIE_NAME = 'atelier_csrf_token';
export const FIRST_RUN_MFA_GRACE_MS = 30 * 60 * 1000;

const DUMMY_LOGIN_PASSWORD_HASH = hashPassword('TryVibe_Timing_Equalizer_Dummy#2026!');

const PRIVATE_IPV4_DOT_PATTERN =
  '(?:10(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){3}|192\\.168(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2}|172\\.(?:1[6-9]|2\\d|3[01])(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2}|100\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])(?:\\.(?:25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)){2})';
const PRIVATE_IPV4_DASH_PATTERN = PRIVATE_IPV4_DOT_PATTERN.replace(/\\\./g, '-');

const DEV_TUNNEL_AUTH_ORIGIN_REGEX =
  /^https:\/\/[a-z0-9-]+-(?:3000|3001)(?:\.[a-z0-9-]+)*\.devtunnels\.ms$/i;
const PRIVATE_LAN_AUTH_ORIGIN_REGEX = new RegExp(
  `^https?:\\/\\/${PRIVATE_IPV4_DOT_PATTERN}:(?:3000|3001)$`,
  'i',
);
const PRIVATE_MAGIC_DNS_AUTH_ORIGIN_REGEX = new RegExp(
  `^https?:\\/\\/(?:${PRIVATE_IPV4_DOT_PATTERN}|${PRIVATE_IPV4_DASH_PATTERN})\\.(?:nip|sslip)\\.io:(?:3000|3001)$`,
  'i',
);
const TAILSCALE_MAGIC_DNS_AUTH_ORIGIN_REGEX =
  /^https?:\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+\.ts\.net(?::(?:3000|3001))?$/i;
const MDNS_LOCAL_AUTH_ORIGIN_REGEX = /^https?:\/\/[a-z0-9-]+\.local:(?:3000|3001)$/i;

export function isAllowedNonProdRemoteAuthOrigin(
  origin: string | undefined,
  nodeEnvOrIsProduction: string | boolean,
  appEnv?: string,
): boolean {
  if (!origin) return false;
  if (typeof nodeEnvOrIsProduction === 'boolean') {
    if (nodeEnvOrIsProduction) return false;
  } else {
    const envLower = nodeEnvOrIsProduction.trim().toLowerCase();
    const appLower = (appEnv ?? '').trim().toLowerCase();
    // V-17: Only auto-allow remote dev origins (Dev Tunnels, LAN IP, Tailscale) in explicit development.
    if (envLower !== 'development' || appLower === 'production' || appLower === 'staging') {
      return false;
    }
  }
  const normalized = origin.trim().replace(/\/+$/, '');
  if (!normalized || normalized === '*') return false;
  return (
    DEV_TUNNEL_AUTH_ORIGIN_REGEX.test(normalized) ||
    PRIVATE_LAN_AUTH_ORIGIN_REGEX.test(normalized) ||
    PRIVATE_MAGIC_DNS_AUTH_ORIGIN_REGEX.test(normalized) ||
    TAILSCALE_MAGIC_DNS_AUTH_ORIGIN_REGEX.test(normalized) ||
    MDNS_LOCAL_AUTH_ORIGIN_REGEX.test(normalized)
  );
}

const VALID_ROLE_SET = new Set<string>(ALL_ROLES);
const VALID_PERMISSION_SET = new Set<string>(ALL_PERMISSIONS);

export interface UserDbRow {
  id: string;
  email: string;
  phone: string | null;
  password_hash: string;
  full_name: string;
  avatar_url: string | null;
  auth_provider?: AuthProviderValue | string | null;
  status: UserStatusValue;
  is_active?: boolean | null;
  deleted_at?: Date | string | null;
  must_change_password?: boolean | null;
  password_changed_at?: Date | string | null;
  mfa_enabled: boolean;
  permission_version: number;
  loyalty_tier: LoyaltyTierValue;
  cod_trust_score: number;
  supplier_id: string | null;
  date_of_birth?: Date | string | null;
  referral_code?: string | null;
  referred_by_user_id?: string | null;
  marketing_email_opt_in?: boolean | null;
  marketing_zns_opt_in?: boolean | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ExtendedUserSummaryDto extends UserSummaryDto {
  isActive?: boolean;
  deletedAt?: string | null;
  codTrustScore?: number;
  vipTier?: LoyaltyTierValue;
  dateOfBirth?: string | null;
  referralCode?: string | null;
  marketingEmailOptIn?: boolean;
  marketingZnsOptIn?: boolean;
}

interface AuthSessionRow {
  id: string;
  user_id: string;
  refresh_token_hash: string;
  token_family_id: string;
  csrf_token: string | null;
  last_access_jti: string | null;
  device_info: string | null;
  ip_address: string | null;
  mfa_verified: boolean;
  expires_at: Date | string;
  revoked: boolean;
  created_at: Date | string;
}

interface TwoFactorRow {
  user_id: string;
  method: 'TOTP' | 'EMAIL_OTP';
  totp_secret_encrypted: string | null;
  recovery_codes_jsonb: unknown;
  verified_at: Date | string | null;
}

export interface VerifyAuthOptions {
  requireMfa?: boolean;
  allowPendingMfa?: boolean;
  allowPreMfaWhenMustChangePassword?: boolean;
  requiredPermissions?: readonly Permission[];
  requireAdminPortalRole?: boolean;
}

export interface TwoFactorVerifyResponse {
  accessToken: string;
  csrfToken: string;
  refreshToken?: string;
  mfaVerified: boolean;
  user: UserSummaryDto;
}

export interface ForgotPasswordResponse {
  sent: boolean;
  expiresInSeconds: number;
  message: string;
}

export interface ResetPasswordResponse {
  reset: boolean;
  message: string;
}

export interface ChangePasswordResponse {
  changed: boolean;
  accessToken: string;
  csrfToken: string;
  user: UserSummaryDto;
  message: string;
}

interface StoredPasswordResetRecord {
  userId: string;
  email: string;
  codeHash: string;
  tokenHash: string;
  attempts: number;
  createdAt: string;
}

const PASSWORD_RESET_TTL_SECONDS = 600;
const PASSWORD_RESET_MAX_ATTEMPTS = 5;
const EMAIL_OTP_TTL_SECONDS = 300;
const EMAIL_OTP_MAX_ATTEMPTS = 5;
const EMAIL_OTP_COOLDOWN_SECONDS = 60;
const TOTP_MAX_FAILED_ATTEMPTS = 5;
const TOTP_LOCKOUT_TTL_SECONDS = 900;
const TOTP_REPLAY_TTL_SECONDS = 120;
const FORGOT_PASSWORD_EMAIL_LIMIT = 5;
const FORGOT_PASSWORD_IP_LIMIT = 20;
const FORGOT_PASSWORD_WINDOW_MS = 10 * 60 * 1000;

function computeRemainingTtlSeconds(createdAtIso: string, maxTtlSeconds: number): number {
  const createdMs = Date.parse(createdAtIso);
  if (!Number.isFinite(createdMs)) {
    return maxTtlSeconds;
  }
  const elapsedSeconds = Math.floor((Date.now() - createdMs) / 1000);
  return Math.max(1, Math.min(maxTtlSeconds, maxTtlSeconds - elapsedSeconds));
}

function assertStrongPassword(password: string): void {
  if (password.length < 8 || password.length > 128) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Mật khẩu mới phải dài từ 8 đến 128 ký tự.',
    );
  }
  const hasLetter = /[a-zA-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  if (!hasLetter || !hasDigit) {
    throw new ApiDomainException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Mật khẩu mới cần bao gồm cả chữ cái và chữ số để đảm bảo an toàn.',
    );
  }
}

function toIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function maskEmail(email: string): string {
  const [local, domain] = email.split('@');
  if (!local || !domain) {
    return email;
  }
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
}

function parseRecoveryCodes(raw: unknown): StoredRecoveryCode[] {
  let list: unknown = raw;
  if (typeof raw === 'string') {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) {
    return [];
  }
  return list
    .filter(
      (item): item is StoredRecoveryCode =>
        typeof item === 'object' &&
        item !== null &&
        typeof (item as { hash?: unknown }).hash === 'string' &&
        typeof (item as { used?: unknown }).used === 'boolean',
    )
    .map((item) => ({ hash: item.hash, used: item.used }));
}

export interface AgencyVaultLifecycleBridge {
  getPublicAgencyProfile(executor?: AtelierDbExecutor): Promise<PublicAgencyProfileResponse>;
  updateGroup(
    params: {
      group: 'legal_einvoice';
      input: UpdateAgencySettingsGroupRequest;
      actorId?: string | null;
      actorEmail?: string | null;
      correlationId?: string | null;
      ipAddress?: string | null;
    },
    externalTx?: AtelierDbExecutor,
  ): Promise<unknown>;
}

const FIRST_RUN_ADVISORY_LOCK_KEY = 78012026;
const LOGIN_MAX_FAILED_ATTEMPTS = 10;
const LOGIN_LOCKOUT_TTL_SECONDS = 900;
const STEPUP_MAX_FAILED_ATTEMPTS = 10;
const STEPUP_LOCKOUT_TTL_SECONDS = 900;

@Injectable()
export class AuthService {
  private readonly forgotPasswordWindows = new Map<string, number[]>();
  private readonly localScopedAttempts = new Map<string, { count: number; expiresAtMs: number }>();
  private agencyVault: AgencyVaultLifecycleBridge | null = null;

  constructor(
    @Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig,
    private readonly db: DatabaseService,
    private readonly redis: AuthRedisService,
    private readonly jwks: JwksService,
    private readonly mail: MailService,
    private readonly audit: AuditService,
  ) {}

  registerAgencyVault(vault: AgencyVaultLifecycleBridge): void {
    this.agencyVault = vault;
  }

  async loadUserSummaryById(
    userId: string,
    executor?: AtelierDbExecutor,
    mfaVerifiedOverride?: boolean,
  ): Promise<ExtendedUserSummaryDto | null> {
    const runner = executor ?? this.db;
    const userRes = await runner.query<UserDbRow>('SELECT * FROM users WHERE id = $1', [userId]);
    if (userRes.rows.length === 0) {
      return null;
    }
    return this.buildUserSummary(userRes.rows[0], runner, mfaVerifiedOverride);
  }

  private formatUserSummary(
    user: UserDbRow,
    roles: Role[],
    permissions: Permission[],
    mfaVerifiedOverride?: boolean,
  ): ExtendedUserSummaryDto {
    const isActive =
      user.is_active !== false &&
      user.status === UserStatus.ACTIVE &&
      !user.deleted_at;

    const rawAuthProvider = (user.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
    const authProvider: AuthProviderValue =
      rawAuthProvider === AuthProvider.GOOGLE
        ? AuthProvider.GOOGLE
        : rawAuthProvider === AuthProvider.GITHUB
          ? AuthProvider.GITHUB
          : AuthProvider.LOCAL;

    return {
      id: user.id,
      email: user.email,
      fullName: user.full_name,
      phone: user.phone,
      avatarUrl: user.avatar_url ?? null,
      authProvider,
      status: user.status,
      isActive,
      deletedAt: user.deleted_at ? toIso(user.deleted_at) : null,
      roles,
      permissions,
      permissionVersion: Number(user.permission_version),
      mfaEnabled: Boolean(user.mfa_enabled),
      ...(mfaVerifiedOverride !== undefined ? { mfaVerified: mfaVerifiedOverride } : {}),
      mustChangePassword: Boolean(user.must_change_password),
      supplierId: user.supplier_id,
      loyaltyTier: user.loyalty_tier,
      vipTier: user.loyalty_tier,
      codTrustScore: Number(user.cod_trust_score ?? 100),
      dateOfBirth: user.date_of_birth
        ? user.date_of_birth instanceof Date
          ? user.date_of_birth.toISOString().slice(0, 10)
          : String(user.date_of_birth).slice(0, 10)
        : null,
      referralCode: user.referral_code ?? null,
      marketingEmailOptIn: user.marketing_email_opt_in !== false,
      marketingZnsOptIn: Boolean(user.marketing_zns_opt_in),
      createdAt: toIso(user.created_at),
      updatedAt: toIso(user.updated_at),
    };
  }

  async buildUserSummary(
    user: UserDbRow,
    executor?: AtelierDbExecutor,
    mfaVerifiedOverride?: boolean,
  ): Promise<ExtendedUserSummaryDto> {
    const runner = executor ?? this.db;

    const rolesRes = await runner.query<{ code: string }>(
      `SELECT r.code
       FROM roles r
       INNER JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = $1
       ORDER BY r.code ASC`,
      [user.id],
    );
    const roles = rolesRes.rows
      .map((r) => r.code)
      .filter((code): code is Role => VALID_ROLE_SET.has(code));

    const permsRes = await runner.query<{ code: string }>(
      `SELECT DISTINCT p.code
       FROM permissions p
       INNER JOIN role_permissions rp ON rp.permission_id = p.id
       INNER JOIN user_roles ur ON ur.role_id = rp.role_id
       WHERE ur.user_id = $1
       ORDER BY p.code ASC`,
      [user.id],
    );
    const permissions = permsRes.rows
      .map((p) => p.code)
      .filter((code): code is Permission => VALID_PERMISSION_SET.has(code));

    return this.formatUserSummary(user, roles, permissions, mfaVerifiedOverride);
  }

  async buildUserSummariesBatch(
    users: readonly UserDbRow[],
    executor?: AtelierDbExecutor,
  ): Promise<ExtendedUserSummaryDto[]> {
    if (users.length === 0) {
      return [];
    }
    const runner = executor ?? this.db;
    const userIds = users.map((u) => u.id);
    const placeholders = userIds.map((_, idx) => `$${idx + 1}`).join(', ');

    const [rolesRes, permsRes] = await Promise.all([
      runner.query<{ user_id: string; code: string }>(
        `SELECT ur.user_id, r.code
         FROM roles r
         INNER JOIN user_roles ur ON ur.role_id = r.id
         WHERE ur.user_id IN (${placeholders})
         ORDER BY r.code ASC`,
        userIds,
      ),
      runner.query<{ user_id: string; code: string }>(
        `SELECT DISTINCT ur.user_id, p.code
         FROM permissions p
         INNER JOIN role_permissions rp ON rp.permission_id = p.id
         INNER JOIN user_roles ur ON ur.role_id = rp.role_id
         WHERE ur.user_id IN (${placeholders})
         ORDER BY p.code ASC`,
        userIds,
      ),
    ]);

    const rolesByUser = new Map<string, Role[]>();
    for (const row of rolesRes.rows) {
      if (!VALID_ROLE_SET.has(row.code)) continue;
      const list = rolesByUser.get(row.user_id) ?? [];
      list.push(row.code as Role);
      rolesByUser.set(row.user_id, list);
    }

    const permsByUser = new Map<string, Permission[]>();
    for (const row of permsRes.rows) {
      if (!VALID_PERMISSION_SET.has(row.code)) continue;
      const list = permsByUser.get(row.user_id) ?? [];
      list.push(row.code as Permission);
      permsByUser.set(row.user_id, list);
    }

    return users.map((user) =>
      this.formatUserSummary(
        user,
        rolesByUser.get(user.id) ?? [],
        permsByUser.get(user.id) ?? [],
      ),
    );
  }

  async authenticateRequest(
    req: Request,
    options: VerifyAuthOptions = {},
  ): Promise<JwtAccessPayload> {
    const token = extractBearerToken(req);
    if (!token) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Thiếu Authorization Bearer token.',
      );
    }

    let payload: JwtAccessPayload;
    try {
      payload = this.jwks.verifyAccessToken(token);
    } catch {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Access token không hợp lệ hoặc đã hết hạn.',
      );
    }

    const isProd =
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '') ||
      isProductionRuntime('', process.env.APP_ENV);
    let jtiRevoked = false;
    let userLocked = false;
    try {
      jtiRevoked = await this.redis.isJtiRevoked(payload.jti);
      if (!jtiRevoked) {
        userLocked = await this.redis.isUserLocked(payload.sub);
      }
    } catch (err) {
      if (err instanceof ApiDomainException) {
        throw err;
      }
      if (isProd) {
        throw new ApiDomainException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Hệ thống kiểm tra phiên đăng nhập (Redis) tạm thời gián đoạn; từ chối truy cập theo cơ chế fail-closed.',
        );
      }
    }

    if (jtiRevoked) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Phiên đăng nhập đã bị thu hồi.',
      );
    }

    if (userLocked) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Tài khoản đã bị khóa.',
      );
    }

    let currentPermVer = await this.redis.getUserPermissionVersion(payload.sub);
    if (currentPermVer === null) {
      const dbUser = await this.db.query<{
        permission_version: number;
        status: string;
        is_active?: boolean | null;
        deleted_at?: Date | string | null;
      }>('SELECT permission_version, status, is_active, deleted_at FROM users WHERE id = $1', [
        payload.sub,
      ]);
      if (dbUser.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.UNAUTHORIZED,
          ErrorCode.UNAUTHORIZED,
          'Tài khoản không tồn tại.',
        );
      }
      const row = dbUser.rows[0];
      currentPermVer = Number(row.permission_version);
      await this.redis.setUserPermissionVersion(payload.sub, currentPermVer);
      if (row.status === UserStatus.LOCKED || row.is_active === false || Boolean(row.deleted_at)) {
        await this.redis.setUserLocked(payload.sub, true);
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.PERMISSION_REVOKED,
          'Tài khoản đã bị khóa hoặc vô hiệu hóa.',
        );
      }
    }

    if (currentPermVer > payload.permissionVersion) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Quyền hạn của tài khoản đã thay đổi. Vui lòng đăng nhập lại hoặc làm mới phiên.',
      );
    }

    const shouldEnforceMfa =
      options.allowPendingMfa !== true && options.requireMfa !== false;
    if (shouldEnforceMfa && !payload.mfaVerified) {
      const mfaUserRes = await this.db.query<{
        mfa_enabled: boolean;
        must_change_password?: boolean | null;
      }>('SELECT mfa_enabled, must_change_password FROM users WHERE id = $1 LIMIT 1', [
        payload.sub,
      ]);
      const mfaRow = mfaUserRes.rows[0];
      const requiresMfa =
        payload.mfaRequired === true ||
        isMfaRequiredForRoles(payload.roles) ||
        Boolean(mfaRow?.mfa_enabled);
      const exemptForForcedPasswordRotation =
        options.allowPreMfaWhenMustChangePassword === true &&
        Boolean(mfaRow?.must_change_password);
      if (requiresMfa && !exemptForForcedPasswordRotation) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.MFA_REQUIRED,
          'Tài khoản yêu cầu xác thực 2 lớp (2FA) trước khi truy cập tài nguyên này.',
        );
      }
    }

    if (options.requiredPermissions && options.requiredPermissions.length > 0) {
      const isSuperAdmin = payload.roles.includes(Role.SUPER_ADMIN);
      const allowed =
        isSuperAdmin ||
        options.requiredPermissions.some((perm) => payload.permissions.includes(perm));
      if (!allowed) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Bạn không có quyền thực hiện thao tác này.',
        );
      }
    }

    return payload;
  }

  isMobileClientRequest(req: Request): boolean {
    const rawPlatform = this.readSingleHeader(req, HTTP_HEADERS.CLIENT_PLATFORM);
    if (isMobileClientPlatform(rawPlatform)) {
      return true;
    }
    const normalized = rawPlatform?.trim().toLowerCase() ?? '';
    return normalized === 'ios' || normalized === 'android';
  }

  private readSingleHeader(req: Request, lowerHeaderName: string): string | undefined {
    const headers = req.headers ?? {};
    for (const [key, val] of Object.entries(headers)) {
      if (key.toLowerCase() !== lowerHeaderName) {
        continue;
      }
      if (typeof val === 'string') {
        return val;
      }
      if (Array.isArray(val) && val.length === 1 && typeof val[0] === 'string') {
        return val[0];
      }
      return undefined;
    }
    return undefined;
  }

  private extractBodyRefreshToken(req: Request): string | null {
    const bodyObj =
      req.body && typeof req.body === 'object' && !Array.isArray(req.body)
        ? (req.body as Record<string, unknown>)
        : null;
    if (typeof bodyObj?.refreshToken === 'string') {
      const trimmed = bodyObj.refreshToken.trim();
      if (trimmed.length >= 16) {
        return trimmed;
      }
    }
    return null;
  }

  private hasOriginOrRefererHeader(req: Request): boolean {
    const rawOrigin = this.readSingleHeader(req, 'origin');
    if (typeof rawOrigin === 'string' && rawOrigin.trim().length > 0) {
      return true;
    }
    const rawReferer = this.readSingleHeader(req, 'referer');
    if (typeof rawReferer === 'string' && rawReferer.trim().length > 0) {
      return true;
    }
    if (Array.isArray(req.headers?.origin) || Array.isArray(req.headers?.referer)) {
      return true;
    }
    return false;
  }

  private validateMobileOriginIfPresent(req: Request): void {
    if (!this.hasOriginOrRefererHeader(req)) {
      return;
    }
    const originHeader = this.extractRequestOrigin(req);
    if (!originHeader || !this.isOriginAllowed(originHeader)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.CSRF_INVALID,
        'Origin không hợp lệ hoặc bị từ chối bởi chính sách bảo vệ CSRF.',
      );
    }
  }

  validateCsrfAndOrigin(req: Request): string {
    const originHeader = this.extractRequestOrigin(req);
    if (!originHeader || !this.isOriginAllowed(originHeader)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.CSRF_INVALID,
        'Origin không hợp lệ hoặc bị từ chối bởi chính sách bảo vệ CSRF.',
      );
    }

    const rawHeaderToken = req.headers['x-csrf-token'];
    const headerToken = Array.isArray(rawHeaderToken) ? rawHeaderToken[0] : rawHeaderToken;
    const cookieToken = this.getCookie(req, CSRF_COOKIE_NAME);

    if (
      !headerToken ||
      !cookieToken ||
      headerToken.trim().length === 0 ||
      !constantTimeEqualString(headerToken.trim(), cookieToken.trim())
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.CSRF_INVALID,
        'Thiếu hoặc sai mã bảo vệ CSRF (X-CSRF-Token).',
      );
    }

    return headerToken.trim();
  }

  async register(input: RegisterRequest, req: Request, res: Response): Promise<LoginResponse> {
    const email = input.email.trim().toLowerCase();
    const phone = input.phone?.trim() || null;
    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    const existingEmail = await this.db.query<{ id: string; auth_provider?: string | null }>(
      'SELECT id, auth_provider FROM users WHERE LOWER(email) = LOWER($1)',
      [email],
    );
    if (existingEmail.rows.length > 0) {
      const existingProvider = (existingEmail.rows[0].auth_provider ?? AuthProvider.LOCAL).toUpperCase();
      if (existingProvider !== AuthProvider.LOCAL) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.EMAIL_BOUND_TO_OAUTH,
          'Email này đã được tạo qua đăng nhập nhanh bằng Google/GitHub nên không thể đăng ký tài khoản mới. Vui lòng tiếp tục đăng nhập bằng Google/GitHub.',
          { authProvider: existingProvider },
        );
      }
      throw new ApiDomainException(
        HttpStatus.CONFLICT,
        ErrorCode.CONFLICT,
        'Email đã được đăng ký trong hệ thống.',
      );
    }

    if (phone) {
      const existingPhone = await this.db.query<{ id: string }>(
        'SELECT id FROM users WHERE phone = $1',
        [phone],
      );
      if (existingPhone.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Số điện thoại đã được sử dụng.',
        );
      }
    }

    const userId = crypto.randomUUID();
    const passwordHash = hashPassword(input.password);
    const referralCode = deterministicReferralCode(`${userId}:${email}`);

    const userSummary = await this.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO users (
          id, email, phone, password_hash, full_name, status,
          mfa_enabled, permission_version, loyalty_tier, cod_trust_score, supplier_id,
          referral_code
        ) VALUES ($1, $2, $3, $4, $5, $6, FALSE, 1, $7, 100, NULL, $8)`,
        [
          userId,
          email,
          phone,
          passwordHash,
          input.fullName.trim(),
          UserStatus.ACTIVE,
          LoyaltyTier.BRONZE,
          referralCode,
        ],
      );

      const customerRole = await tx.query<{ id: string }>(
        'SELECT id FROM roles WHERE code = $1',
        [Role.CUSTOMER],
      );
      if (customerRole.rows.length > 0) {
        await tx.query(
          `INSERT INTO user_roles (user_id, role_id)
           VALUES ($1, $2)
           ON CONFLICT (user_id, role_id) DO NOTHING`,
          [userId, customerRole.rows[0].id],
        );
      }

      await tx.query(
        `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
         VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, getDailyTryOnLimitForTier(LoyaltyTier.BRONZE)],
      );

      await tx.query(
        `INSERT INTO loyalty_wallets (
           user_id, available_points, pending_points, lifetime_earned_points,
           lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
         ) VALUES ($1, 0, 0, 0, 0, 0, $2, NOW())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, LoyaltyTier.BRONZE],
      );

      await this.audit.record(
        {
          actorId: userId,
          actorEmail: email,
          actorType: AuditActorType.USER,
          action: 'USER_REGISTERED',
          resourceType: 'user',
          resourceId: userId,
          afterJsonb: { email, fullName: input.fullName.trim(), role: Role.CUSTOMER },
          correlationId,
          ipAddress,
        },
        tx,
      );

      const summary = await this.loadUserSummaryById(userId, tx, false);
      if (!summary) {
        throw new Error('Failed to load newly created user.');
      }
      return summary;
    });

    await this.redis.setUserPermissionVersion(userSummary.id, userSummary.permissionVersion);
    await this.redis.setUserLocked(userSummary.id, false);

    const { accessToken, csrfToken, refreshToken } = await this.createFreshSessionAndTokens({
      user: userSummary,
      mfaVerified: false,
      req,
      res,
    });
    const includeRefreshToken = this.isMobileClientRequest(req);

    return {
      accessToken,
      csrfToken,
      ...(includeRefreshToken ? { refreshToken } : {}),
      mfaRequired: false,
      user: userSummary,
    };
  }

  async login(input: LoginRequest, req: Request, res: Response): Promise<LoginResponse> {
    const email = input.email.trim().toLowerCase();
    const loginAccountHash = sha256Hex(email);
    const priorLoginFailures = await this.getScopedAttemptsSafe('login', loginAccountHash);
    if (priorLoginFailures >= LOGIN_MAX_FAILED_ATTEMPTS) {
      throw this.buildPasswordLockoutException(
        'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá 10 lần liên tiếp. Vui lòng thử lại sau.',
        LOGIN_MAX_FAILED_ATTEMPTS,
        LOGIN_LOCKOUT_TTL_SECONDS,
      );
    }

    const userRes = await this.db.query<UserDbRow>(
      'SELECT * FROM users WHERE LOWER(email) = LOWER($1)',
      [email],
    );

    if (userRes.rows.length === 0) {
      verifyPassword(input.password, DUMMY_LOGIN_PASSWORD_HASH);
      const failures = await this.incrementScopedAttemptsSafe(
        'login',
        loginAccountHash,
        LOGIN_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= LOGIN_MAX_FAILED_ATTEMPTS) {
        throw this.buildPasswordLockoutException(
          'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá 10 lần liên tiếp. Vui lòng thử lại sau.',
          LOGIN_MAX_FAILED_ATTEMPTS,
          LOGIN_LOCKOUT_TTL_SECONDS,
        );
      }
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Email hoặc mật khẩu không chính xác.',
      );
    }

    const userRow = userRes.rows[0];
    const authProvider = (userRow.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
    if (authProvider !== AuthProvider.LOCAL) {
      verifyPassword(input.password, DUMMY_LOGIN_PASSWORD_HASH);
      const failures = await this.incrementScopedAttemptsSafe(
        'login',
        loginAccountHash,
        LOGIN_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= LOGIN_MAX_FAILED_ATTEMPTS) {
        throw this.buildPasswordLockoutException(
          'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá 10 lần liên tiếp. Vui lòng thử lại sau.',
          LOGIN_MAX_FAILED_ATTEMPTS,
          LOGIN_LOCKOUT_TTL_SECONDS,
        );
      }
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_ONLY_ACCOUNT,
        'Tài khoản này sử dụng đăng nhập nhanh Google/GitHub và không có mật khẩu. Vui lòng bấm Đăng nhập bằng Google/GitHub.',
        { authProvider },
      );
    }

    if (!verifyPassword(input.password, userRow.password_hash)) {
      const failures = await this.incrementScopedAttemptsSafe(
        'login',
        loginAccountHash,
        LOGIN_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= LOGIN_MAX_FAILED_ATTEMPTS) {
        throw this.buildPasswordLockoutException(
          'Tài khoản tạm thời bị khóa đăng nhập 15 phút do nhập sai mật khẩu quá 10 lần liên tiếp. Vui lòng thử lại sau.',
          LOGIN_MAX_FAILED_ATTEMPTS,
          LOGIN_LOCKOUT_TTL_SECONDS,
        );
      }
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Email hoặc mật khẩu không chính xác.',
      );
    }

    await this.resetScopedAttemptsSafe('login', loginAccountHash);

    if (userRow.status === UserStatus.LOCKED || userRow.is_active === false || Boolean(userRow.deleted_at)) {
      await this.redis.setUserLocked(userRow.id, true);
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Tài khoản đã bị khóa hoặc vô hiệu hóa. Vui lòng liên hệ quản trị viên.',
      );
    }

    if (userRow.status !== UserStatus.ACTIVE) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Tài khoản chưa được kích hoạt.',
      );
    }

    const summaryWithoutMfa = await this.buildUserSummary(userRow);
    this.assertLoginAllowedForRoles(summaryWithoutMfa.roles);
    const requiresMfa = isMfaRequiredForRoles(summaryWithoutMfa.roles) || Boolean(userRow.mfa_enabled);
    let mfaVerified = false;

    const trimmedTotpCode = input.totpCode?.trim() ?? '';
    if (trimmedTotpCode.length > 0) {
      const existingFailures = await this.getTotpFailedAttemptsSafe(userRow.id);
      if (existingFailures >= TOTP_MAX_FAILED_ATTEMPTS) {
        throw this.buildTotpLockoutException();
      }
      if (requiresMfa) {
        const verified = await this.tryVerifyTotpOrRecovery(userRow.id, trimmedTotpCode);
        if (verified) {
          await this.resetTotpFailedAttemptsSafe(userRow.id);
          mfaVerified = true;
        } else {
          const failures = await this.incrementTotpFailedAttemptsSafe(
            userRow.id,
            TOTP_LOCKOUT_TTL_SECONDS,
          );
          if (failures >= TOTP_MAX_FAILED_ATTEMPTS) {
            throw this.buildTotpLockoutException();
          }
        }
      }
    }

    const mfaRequired = requiresMfa && !mfaVerified;
    const userSummary: UserSummaryDto = {
      ...summaryWithoutMfa,
      mfaVerified,
    };

    await this.redis.setUserPermissionVersion(userSummary.id, userSummary.permissionVersion);
    await this.redis.setUserLocked(userSummary.id, false);

    const { accessToken, csrfToken, refreshToken } = await this.createFreshSessionAndTokens({
      user: userSummary,
      mfaVerified,
      mfaRequired,
      req,
      res,
    });
    const includeRefreshToken = this.isMobileClientRequest(req);

    return {
      accessToken,
      csrfToken,
      ...(includeRefreshToken ? { refreshToken } : {}),
      mfaRequired,
      user: userSummary,
    };
  }

  async refresh(req: Request, res: Response): Promise<RefreshResponse> {
    const isMobileClient = this.isMobileClientRequest(req);
    const bodyRefreshToken = this.extractBodyRefreshToken(req);
    const isMobileBearerMode = isMobileClient && bodyRefreshToken !== null;

    let headerCsrf: string | null = null;
    let rawRefreshToken: string | null;

    if (isMobileBearerMode) {
      this.validateMobileOriginIfPresent(req);
      rawRefreshToken = bodyRefreshToken;
    } else {
      headerCsrf = this.validateCsrfAndOrigin(req);
      rawRefreshToken = this.getCookie(req, REFRESH_COOKIE_NAME);
    }

    if (!rawRefreshToken) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Không tìm thấy refresh token trong phiên.',
      );
    }

    const tokenHash = sha256Hex(rawRefreshToken);
    const sessionRes = await this.db.query<AuthSessionRow>(
      'SELECT * FROM auth_sessions WHERE refresh_token_hash = $1',
      [tokenHash],
    );

    if (sessionRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Refresh token không hợp lệ.',
      );
    }

    const session = sessionRes.rows[0];
    const familyAlreadyRevoked = await this.redis.isTokenFamilyRevoked(session.token_family_id);

    if (session.revoked || familyAlreadyRevoked) {
      await this.handleTokenReuseAttack(session, req, res);
    }

    if (new Date(session.expires_at).getTime() <= Date.now()) {
      await this.db.query('UPDATE auth_sessions SET revoked = TRUE WHERE id = $1', [session.id]);
      this.clearAuthCookies(req, res);
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Refresh token đã hết hạn. Vui lòng đăng nhập lại.',
      );
    }

    if (
      !isMobileBearerMode &&
      session.csrf_token &&
      (!headerCsrf || !constantTimeEqualString(session.csrf_token, headerCsrf))
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.CSRF_INVALID,
        'Mã bảo vệ CSRF không khớp với phiên đăng nhập.',
      );
    }

    const userRes = await this.db.query<UserDbRow>('SELECT * FROM users WHERE id = $1', [
      session.user_id,
    ]);
    if (userRes.rows.length === 0) {
      this.clearAuthCookies(req, res);
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Tài khoản không còn tồn tại.',
      );
    }

    const userRow = userRes.rows[0];
    if (userRow.status !== UserStatus.ACTIVE || userRow.is_active === false || Boolean(userRow.deleted_at)) {
      await this.db.query('UPDATE auth_sessions SET revoked = TRUE WHERE token_family_id = $1', [
        session.token_family_id,
      ]);
      this.clearAuthCookies(req, res);
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Tài khoản đã bị khóa hoặc tạm ngừng hoạt động.',
      );
    }

    let mfaVerified = Boolean(session.mfa_verified);
    const provisionalSummary = await this.buildUserSummary(userRow, undefined, mfaVerified);
    if (
      mfaVerified &&
      !userRow.mfa_enabled &&
      isMfaRequiredForRoles(provisionalSummary.roles)
    ) {
      const createdAtMs = userRow.created_at ? new Date(userRow.created_at).getTime() : Number.NaN;
      if (!Number.isFinite(createdAtMs) || Date.now() - createdAtMs >= FIRST_RUN_MFA_GRACE_MS) {
        mfaVerified = false;
      }
    }
    const userSummary: UserSummaryDto = {
      ...provisionalSummary,
      mfaVerified,
    };
    if (!isLoginAllowedForRoles(userSummary.roles)) {
      await this.db.query('UPDATE auth_sessions SET revoked = TRUE WHERE token_family_id = $1', [
        session.token_family_id,
      ]);
      await this.redis.revokeTokenFamily(session.token_family_id);
      this.clearAuthCookies(req, res);
      this.assertLoginAllowedForRoles(userSummary.roles);
    }
    const requiresMfa = isMfaRequiredForRoles(userSummary.roles) || Boolean(userRow.mfa_enabled);
    const mfaRequired = requiresMfa && !mfaVerified;
    const rotated = await this.rotateSessionAtomic({
      previousSession: session,
      user: userSummary,
      mfaVerified,
      mfaRequired,
      req,
      res,
    });

    await this.redis.setUserPermissionVersion(userSummary.id, userSummary.permissionVersion);

    return {
      accessToken: rotated.accessToken,
      csrfToken: rotated.csrfToken,
      ...(isMobileBearerMode ? { refreshToken: rotated.refreshToken } : {}),
      mfaRequired,
      user: userSummary,
    };
  }

  async logout(req: Request, res: Response): Promise<{ loggedOut: boolean }> {
    const isMobileClient = this.isMobileClientRequest(req);
    const bodyRefreshToken = this.extractBodyRefreshToken(req);
    const bearer = extractBearerToken(req);
    const isMobileBearerMode = isMobileClient && (bodyRefreshToken !== null || Boolean(bearer));

    if (isMobileBearerMode) {
      this.validateMobileOriginIfPresent(req);
    } else {
      this.validateCsrfAndOrigin(req);
    }

    const rawRefreshToken =
      (isMobileClient ? bodyRefreshToken : null) ?? this.getCookie(req, REFRESH_COOKIE_NAME);
    if (rawRefreshToken) {
      const tokenHash = sha256Hex(rawRefreshToken);
      const sessionRes = await this.db.query<AuthSessionRow>(
        'SELECT * FROM auth_sessions WHERE refresh_token_hash = $1',
        [tokenHash],
      );
      if (sessionRes.rows.length > 0) {
        const session = sessionRes.rows[0];
        const familyRows = await this.db.query<{ last_access_jti: string | null }>(
          'SELECT last_access_jti FROM auth_sessions WHERE token_family_id = $1',
          [session.token_family_id],
        );
        await this.db.query(
          'UPDATE auth_sessions SET revoked = TRUE WHERE token_family_id = $1',
          [session.token_family_id],
        );
        await this.redis.revokeTokenFamily(session.token_family_id);
        for (const row of familyRows.rows) {
          if (row.last_access_jti) {
            await this.redis.revokeJti(row.last_access_jti, this.config.jwt.accessTtlSeconds);
          }
        }
      }
    }

    if (bearer) {
      try {
        const payload = this.jwks.verifyAccessToken(bearer);
        const remaining = Math.max(60, payload.exp - Math.floor(Date.now() / 1000));
        await this.redis.revokeJti(payload.jti, remaining);
      } catch {
        // Ignore expired/invalid access token during logout
      }
    }

    this.clearAuthCookies(req, res);
    return { loggedOut: true };
  }

  async forgotPassword(
    input: { email: string },
    req: Request,
  ): Promise<ForgotPasswordResponse> {
    const email = input.email.trim().toLowerCase();
    const ipAddress = this.getClientIp(req) || '127.0.0.1';
    const correlationId = getCorrelationIdFromRequest(req);

    // Per-IP and per-email sliding-window rate limits (Redis-backed with memory fallback)
    await this.enforceForgotPasswordRateLimit(`ip:${ipAddress}`, FORGOT_PASSWORD_IP_LIMIT);
    await this.enforceForgotPasswordRateLimit(
      `email:${sha256Hex(email)}`,
      FORGOT_PASSWORD_EMAIL_LIMIT,
    );

    const uniformResponse: ForgotPasswordResponse = {
      sent: true,
      expiresInSeconds: PASSWORD_RESET_TTL_SECONDS,
      message:
        'Nếu email tồn tại trong hệ thống, mã khôi phục 6 chữ số có hiệu lực trong 10 phút đã được gửi tới hộp thư của bạn.',
    };

    const userRes = await this.db.query<
      Pick<UserDbRow, 'id' | 'email' | 'full_name' | 'status' | 'auth_provider'>
    >(
      'SELECT id, email, full_name, status, auth_provider FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
      [email],
    );

    if (userRes.rows.length === 0) {
      return uniformResponse;
    }

    const user = userRes.rows[0];
    const authProvider = (user.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
    if (authProvider !== AuthProvider.LOCAL) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_ONLY_ACCOUNT,
        'Tài khoản này sử dụng đăng nhập nhanh Google/GitHub và không có mật khẩu. Vui lòng bấm Đăng nhập bằng Google/GitHub.',
        { authProvider },
      );
    }
    if (user.status !== UserStatus.ACTIVE) {
      return uniformResponse;
    }

    const otpCode = generateNumericOtp(6);
    const recoveryToken = generateOpaqueToken(32);
    const emailHash = sha256Hex(email);
    const codeHash = sha256Hex(otpCode);
    const tokenHash = sha256Hex(recoveryToken);

    const existingRaw = await this.redis.getPasswordResetKey(`email:${emailHash}`);
    if (existingRaw) {
      await this.clearPasswordResetArtifacts(emailHash, existingRaw);
    }

    const record: StoredPasswordResetRecord = {
      userId: user.id,
      email,
      codeHash,
      tokenHash,
      attempts: 0,
      createdAt: new Date().toISOString(),
    };

    // Store ONLY SHA-256 hashes bound to (normalizedEmail, sha256(code/token)) — never global `code:${codeHash}`
    await Promise.all([
      this.redis.setPasswordResetKey(
        `email:${emailHash}`,
        JSON.stringify(record),
        PASSWORD_RESET_TTL_SECONDS,
      ),
      this.redis.setPasswordResetKey(
        `email_code:${emailHash}:${codeHash}`,
        user.id,
        PASSWORD_RESET_TTL_SECONDS,
      ),
      this.redis.setPasswordResetKey(
        `email_tok:${emailHash}:${tokenHash}`,
        user.id,
        PASSWORD_RESET_TTL_SECONDS,
      ),
      this.redis.resetPasswordResetAttempts(emailHash),
    ]);

    const storefrontBase =
      typeof this.mail?.resolveStorefrontBaseUrl === 'function'
        ? this.mail.resolveStorefrontBaseUrl()
        : resolveReachableStorefrontBaseUrl({
            envStorefrontUrl:
              process.env.PUBLIC_STOREFRONT_URL?.trim() ||
              process.env.STOREFRONT_URL?.trim() ||
              process.env.NEXT_PUBLIC_STOREFRONT_URL?.trim() ||
              this.config.oauth.storefrontRedirectBase,
          });
    const resetLink = `${storefrontBase}/quen-mat-khau?email=${encodeURIComponent(user.email)}&token=${encodeURIComponent(recoveryToken)}`;

    try {
      await this.mail.sendPasswordResetEmail({
        to: user.email,
        fullName: user.full_name,
        otpCode,
        resetLink,
        ttlMinutes: Math.round(PASSWORD_RESET_TTL_SECONDS / 60),
      });
    } catch (error) {
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể gửi email khôi phục mật khẩu qua máy chủ SMTP lúc này.',
        { detail: error instanceof Error ? error.message : String(error) },
      );
    }

    await this.audit.record({
      actorId: user.id,
      actorEmail: user.email,
      actorType: AuditActorType.USER,
      action: 'PASSWORD_RESET_REQUESTED',
      resourceType: 'user',
      resourceId: user.id,
      afterJsonb: {
        ttlSeconds: PASSWORD_RESET_TTL_SECONDS,
        maskedEmail: maskEmail(user.email),
      },
      correlationId,
      ipAddress,
    });

    return uniformResponse;
  }

  async resetPassword(
    input: {
      email?: string;
      code?: string;
      token?: string;
      otp?: string;
      newPassword: string;
    },
    req: Request,
    res: Response,
  ): Promise<ResetPasswordResponse> {
    const normalizedEmail = input.email?.trim().toLowerCase() ?? '';
    if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Vui lòng cung cấp địa chỉ email tài khoản cần đặt lại mật khẩu.',
      );
    }

    const emailHash = sha256Hex(normalizedEmail);
    const recordKey = `email:${emailHash}`;

    // Atomically increment attempt counter & enforce strict 5-attempt lockout BEFORE returning validation errors
    const attempts = await this.redis.incrementPasswordResetAttempts(
      emailHash,
      PASSWORD_RESET_TTL_SECONDS,
    );
    if (attempts > PASSWORD_RESET_MAX_ATTEMPTS) {
      const existingRaw = await this.redis.getPasswordResetKey(recordKey);
      await this.clearPasswordResetArtifacts(emailHash, existingRaw);
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        'Bạn đã nhập sai mã khôi phục mật khẩu quá số lần cho phép (5 lần). Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
        { maxAttempts: PASSWORD_RESET_MAX_ATTEMPTS },
      );
    }

    const rawStored = await this.redis.getPasswordResetKey(recordKey);
    if (!rawStored) {
      if (attempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
        throw new ApiDomainException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.RATE_LIMITED,
          'Bạn đã nhập sai mã khôi phục mật khẩu quá số lần cho phép (5 lần). Vui lòng yêu cầu mã mới sau.',
          { maxAttempts: PASSWORD_RESET_MAX_ATTEMPTS },
        );
      }
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã khôi phục mật khẩu không hợp lệ hoặc đã hết hạn.',
      );
    }

    let stored: StoredPasswordResetRecord;
    try {
      stored = JSON.parse(rawStored) as StoredPasswordResetRecord;
    } catch {
      await this.redis.deletePasswordResetKey(recordKey);
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mã khôi phục mật khẩu không hợp lệ hoặc đã hết hạn.',
      );
    }

    if ((stored.attempts ?? 0) >= PASSWORD_RESET_MAX_ATTEMPTS) {
      await this.clearPasswordResetArtifacts(emailHash, rawStored);
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        'Bạn đã nhập sai mã khôi phục mật khẩu quá số lần cho phép (5 lần). Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
        { maxAttempts: PASSWORD_RESET_MAX_ATTEMPTS },
      );
    }

    const rawSecret = (input.code ?? input.otp ?? input.token ?? '').trim();
    let codeMatched = false;
    let tokenMatched = false;

    if (rawSecret.length > 0) {
      const compactOtpHash = sha256Hex(rawSecret.replace(/\s+/g, ''));
      const rawTokenHash = sha256Hex(rawSecret);

      const [boundCodeUserId, boundTokenUserId] = await Promise.all([
        this.redis.getPasswordResetKey(`email_code:${emailHash}:${compactOtpHash}`),
        this.redis.getPasswordResetKey(`email_tok:${emailHash}:${rawTokenHash}`),
      ]);

      codeMatched =
        Boolean(boundCodeUserId) &&
        boundCodeUserId === stored.userId &&
        constantTimeEqualString(compactOtpHash, stored.codeHash);
      tokenMatched =
        Boolean(boundTokenUserId) &&
        boundTokenUserId === stored.userId &&
        constantTimeEqualString(rawTokenHash, stored.tokenHash);
    }

    if (!codeMatched && !tokenMatched) {
      const nextAttempts = Math.max((stored.attempts ?? 0) + 1, attempts);
      if (nextAttempts >= PASSWORD_RESET_MAX_ATTEMPTS) {
        await this.clearPasswordResetArtifacts(emailHash, rawStored);
        throw new ApiDomainException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.RATE_LIMITED,
          'Bạn đã nhập sai mã khôi phục mật khẩu quá số lần cho phép (5 lần). Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
          { maxAttempts: PASSWORD_RESET_MAX_ATTEMPTS },
        );
      }

      const remainingTtl = computeRemainingTtlSeconds(
        stored.createdAt,
        PASSWORD_RESET_TTL_SECONDS,
      );
      await this.redis.setPasswordResetKey(
        recordKey,
        JSON.stringify({ ...stored, attempts: nextAttempts }),
        remainingTtl,
      );
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        rawSecret
          ? 'Mã khôi phục mật khẩu không chính xác hoặc đã hết hạn.'
          : 'Vui lòng cung cấp mã xác thực 6 chữ số hoặc token khôi phục.',
        { attemptsRemaining: Math.max(0, PASSWORD_RESET_MAX_ATTEMPTS - nextAttempts) },
      );
    }

    assertStrongPassword(input.newPassword);

    // Single-use: immediately delete email-bound recovery keys & reset attempts in Redis
    await Promise.all([
      this.clearPasswordResetArtifacts(emailHash, rawStored),
      this.redis.resetPasswordResetAttempts(emailHash),
    ]);

    const newPasswordHash = hashPassword(input.newPassword);
    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    const txResult = await this.db.transaction(async (tx) => {
      const existingUserRes = await tx.query<Pick<UserDbRow, 'id' | 'auth_provider'>>(
        'SELECT id, auth_provider FROM users WHERE id = $1 LIMIT 1',
        [stored.userId],
      );
      if (existingUserRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy tài khoản người dùng.',
        );
      }
      const existingProvider = (
        existingUserRes.rows[0].auth_provider ?? AuthProvider.LOCAL
      ).toUpperCase();
      if (existingProvider !== AuthProvider.LOCAL) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.OAUTH_ONLY_ACCOUNT,
          'Tài khoản đăng nhập nhanh Google/GitHub không sử dụng mật khẩu nội bộ nên không thể đặt lại mật khẩu.',
          { authProvider: existingProvider },
        );
      }

      const updatedUser = await tx.query<
        Pick<UserDbRow, 'id' | 'email' | 'full_name' | 'permission_version'>
      >(
        `UPDATE users
         SET password_hash = $1,
             must_change_password = FALSE,
             password_changed_at = NOW(),
             permission_version = permission_version + 1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING id, email, full_name, permission_version`,
        [newPasswordHash, stored.userId],
      );
      if (updatedUser.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy tài khoản người dùng.',
        );
      }

      const activeSessions = await tx.query<{
        token_family_id: string;
        last_access_jti: string | null;
      }>(
        `SELECT token_family_id, last_access_jti
         FROM auth_sessions
         WHERE user_id = $1 AND revoked = FALSE`,
        [stored.userId],
      );

      await tx.query(
        'UPDATE auth_sessions SET revoked = TRUE WHERE user_id = $1 AND revoked = FALSE',
        [stored.userId],
      );

      const newPermVersion = Number(updatedUser.rows[0].permission_version);

      await this.audit.record(
        {
          actorId: stored.userId,
          actorEmail: updatedUser.rows[0].email,
          actorType: AuditActorType.USER,
          action: 'PASSWORD_RESET_COMPLETED',
          resourceType: 'user',
          resourceId: stored.userId,
          afterJsonb: {
            permissionVersion: newPermVersion,
            revokedSessionsCount: activeSessions.rows.length,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return {
        userId: stored.userId,
        email: updatedUser.rows[0].email,
        fullName: updatedUser.rows[0].full_name ?? 'Quý khách',
        permissionVersion: newPermVersion,
        sessions: activeSessions.rows,
      };
    });

    await this.revokeAllSessionsInRedis(
      txResult.userId,
      txResult.permissionVersion,
      txResult.sessions,
    );
    this.clearAuthCookies(req, res);

    await this.notifyPasswordChangedNonFatal({
      userId: txResult.userId,
      to: txResult.email,
      fullName: txResult.fullName,
      ipAddress,
      flowLabelVi: 'Khôi phục mật khẩu qua Email OTP',
    });

    return {
      reset: true,
      message:
        'Đặt lại mật khẩu thành công. Tất cả phiên đăng nhập cũ đã bị thu hồi; vui lòng đăng nhập lại bằng mật khẩu mới.',
    };
  }

  async changePassword(
    authUser: JwtAccessPayload,
    input: { currentPassword: string; newPassword: string },
    req: Request,
    res: Response,
  ): Promise<ChangePasswordResponse> {
    assertStrongPassword(input.newPassword);

    if (input.currentPassword === input.newPassword) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mật khẩu mới phải khác với mật khẩu hiện tại.',
      );
    }

    const userRes = await this.db.query<UserDbRow>(
      'SELECT * FROM users WHERE id = $1 LIMIT 1',
      [authUser.sub],
    );
    if (userRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản người dùng.',
      );
    }

    const userRow = userRes.rows[0];
    const requiresMfa = isMfaRequiredForRoles(authUser.roles) || Boolean(userRow.mfa_enabled);
    if (requiresMfa && authUser.mfaVerified !== true && !userRow.must_change_password) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MFA_REQUIRED,
        'Tài khoản yêu cầu xác thực 2 lớp (2FA) trước khi đổi mật khẩu.',
      );
    }

    const authProvider = (userRow.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
    if (authProvider !== AuthProvider.LOCAL) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_ONLY_ACCOUNT,
        'Tài khoản đăng nhập nhanh Google/GitHub không sử dụng mật khẩu nội bộ nên không thể đổi mật khẩu.',
        { authProvider },
      );
    }

    const stepUpHash = sha256Hex(authUser.sub);
    const priorStepUpFailures = await this.getScopedAttemptsSafe('stepup', stepUpHash);
    if (priorStepUpFailures >= STEPUP_MAX_FAILED_ATTEMPTS) {
      throw this.buildPasswordLockoutException(
        'Tài khoản tạm thời bị khóa xác nhận mật khẩu 15 phút do nhập sai quá 10 lần liên tiếp. Vui lòng thử lại sau.',
        STEPUP_MAX_FAILED_ATTEMPTS,
        STEPUP_LOCKOUT_TTL_SECONDS,
      );
    }

    if (!verifyPassword(input.currentPassword, userRow.password_hash)) {
      const failures = await this.incrementScopedAttemptsSafe(
        'stepup',
        stepUpHash,
        STEPUP_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= STEPUP_MAX_FAILED_ATTEMPTS) {
        throw this.buildPasswordLockoutException(
          'Tài khoản tạm thời bị khóa xác nhận mật khẩu 15 phút do nhập sai quá 10 lần liên tiếp. Vui lòng thử lại sau.',
          STEPUP_MAX_FAILED_ATTEMPTS,
          STEPUP_LOCKOUT_TTL_SECONDS,
        );
      }
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Mật khẩu hiện tại không chính xác.',
      );
    }
    await this.resetScopedAttemptsSafe('stepup', stepUpHash);

    const newPasswordHash = hashPassword(input.newPassword);
    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    const txResult = await this.db.transaction(async (tx) => {
      const updatedUser = await tx.query<UserDbRow>(
        `UPDATE users
         SET password_hash = $1,
             must_change_password = FALSE,
             password_changed_at = NOW(),
             permission_version = permission_version + 1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [newPasswordHash, authUser.sub],
      );

      const activeSessions = await tx.query<{
        token_family_id: string;
        last_access_jti: string | null;
      }>(
        `SELECT token_family_id, last_access_jti
         FROM auth_sessions
         WHERE user_id = $1 AND revoked = FALSE`,
        [authUser.sub],
      );

      await tx.query(
        'UPDATE auth_sessions SET revoked = TRUE WHERE user_id = $1 AND revoked = FALSE',
        [authUser.sub],
      );

      const summary = await this.buildUserSummary(
        updatedUser.rows[0],
        tx,
        Boolean(authUser.mfaVerified),
      );

      await this.audit.record(
        {
          actorId: authUser.sub,
          actorEmail: summary.email,
          actorType: AuditActorType.USER,
          action: 'PASSWORD_CHANGED',
          resourceType: 'user',
          resourceId: authUser.sub,
          afterJsonb: {
            permissionVersion: summary.permissionVersion,
            revokedSessionsCount: activeSessions.rows.length,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return {
        userSummary: summary,
        sessions: activeSessions.rows,
      };
    });

    await this.revokeAllSessionsInRedis(
      txResult.userSummary.id,
      txResult.userSummary.permissionVersion,
      txResult.sessions,
      authUser.jti,
    );

    const nextMfaVerified = Boolean(authUser.mfaVerified);
    const nextRequiresMfa =
      isMfaRequiredForRoles(txResult.userSummary.roles) || Boolean(userRow.mfa_enabled);
    const { accessToken, csrfToken } = await this.createFreshSessionAndTokens({
      user: txResult.userSummary,
      mfaVerified: nextMfaVerified,
      mfaRequired: nextRequiresMfa && !nextMfaVerified,
      req,
      res,
    });

    await this.notifyPasswordChangedNonFatal({
      userId: txResult.userSummary.id,
      to: txResult.userSummary.email,
      fullName: txResult.userSummary.fullName,
      ipAddress,
      flowLabelVi: 'Đổi mật khẩu trực tiếp trong Tài khoản',
    });

    return {
      changed: true,
      accessToken,
      csrfToken,
      user: txResult.userSummary,
      message: 'Đổi mật khẩu thành công. Phiên đăng nhập đã được làm mới an toàn.',
    };
  }

  private async notifyPasswordChangedNonFatal(params: {
    userId: string;
    to: string;
    fullName: string;
    ipAddress?: string | null;
    flowLabelVi: string;
  }): Promise<void> {
    if (typeof this.mail?.sendPasswordChangedConfirmationEmail !== 'function') {
      return;
    }
    try {
      await this.mail.sendPasswordChangedConfirmationEmail({
        to: params.to,
        fullName: params.fullName,
        changedAtIso: new Date().toISOString(),
        maskedIp: maskClientIpForSecurityEmail(params.ipAddress),
        flowLabelVi: params.flowLabelVi,
      });
    } catch {
      // Non-fatal: SMTP failure must never roll back an already-committed password rotation
    }
  }

  private async enforceForgotPasswordRateLimit(bucketKey: string, limit: number): Promise<void> {
    const windowSeconds = Math.max(1, Math.ceil(FORGOT_PASSWORD_WINDOW_MS / 1000));
    if (typeof this.redis.incrementScopedAttempts === 'function') {
      const count = await this.redis.incrementScopedAttempts(
        'forgot_pwd',
        sha256Hex(bucketKey),
        windowSeconds,
      );
      if (count > limit) {
        throw new ApiDomainException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.RATE_LIMITED,
          `Bạn đã yêu cầu khôi phục mật khẩu quá nhiều lần. Vui lòng thử lại sau ${windowSeconds} giây.`,
          { retryAfterSeconds: windowSeconds },
        );
      }
      return;
    }

    const now = Date.now();
    const cutoff = now - FORGOT_PASSWORD_WINDOW_MS;
    const existing = this.forgotPasswordWindows.get(bucketKey) ?? [];
    const active = existing.filter((ts) => ts > cutoff);
    if (active.length >= limit) {
      const oldest = active[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + FORGOT_PASSWORD_WINDOW_MS - now) / 1000),
      );
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        `Bạn đã yêu cầu khôi phục mật khẩu quá nhiều lần. Vui lòng thử lại sau ${retryAfterSeconds} giây.`,
        { retryAfterSeconds },
      );
    }
    active.push(now);
    this.forgotPasswordWindows.set(bucketKey, active);

    if (this.forgotPasswordWindows.size > 2000) {
      for (const [key, timestamps] of this.forgotPasswordWindows.entries()) {
        if (timestamps.length === 0 || timestamps[timestamps.length - 1] <= cutoff) {
          this.forgotPasswordWindows.delete(key);
        }
      }
    }
  }

  private async revokeAllSessionsInRedis(
    userId: string,
    newPermissionVersion: number,
    sessions: Array<{ token_family_id: string; last_access_jti: string | null }>,
    currentAccessJti?: string,
  ): Promise<void> {
    await this.redis.setUserPermissionVersion(userId, newPermissionVersion);

    const uniqueFamilies = new Set<string>();
    const uniqueJtis = new Set<string>();
    for (const row of sessions) {
      if (row.token_family_id) {
        uniqueFamilies.add(row.token_family_id);
      }
      if (row.last_access_jti) {
        uniqueJtis.add(row.last_access_jti);
      }
    }
    if (currentAccessJti) {
      uniqueJtis.add(currentAccessJti);
    }

    await Promise.all([
      ...[...uniqueFamilies].map((familyId) =>
        this.redis.revokeTokenFamily(familyId, this.config.jwt.refreshTtlSeconds),
      ),
      ...[...uniqueJtis].map((jti) =>
        this.redis.revokeJti(jti, this.config.jwt.accessTtlSeconds),
      ),
    ]);
  }

  async getMe(authUser: JwtAccessPayload): Promise<UserSummaryDto> {
    const summary = await this.loadUserSummaryById(authUser.sub, undefined, authUser.mfaVerified);
    if (!summary) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy thông tin người dùng.',
      );
    }
    return summary;
  }

  /**
   * Step-Up Password Re-Verification for sensitive agency settings (Banking, Legal/E-Invoice, SMTP/OAuth)
   * and account email/recovery-code mutations.
   */
  async verifyStepUpPassword(
    userId: string,
    currentPassword?: string,
  ): Promise<InternalVerifyStepUpResponse> {
    if (!currentPassword || currentPassword.trim().length === 0) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.STEP_UP_AUTH_REQUIRED,
        'Thao tác bảo mật quan trọng yêu cầu nhập lại mật khẩu hiện tại để xác nhận.',
      );
    }

    const userRes = await this.db.query<
      Pick<
        UserDbRow,
        'id' | 'password_hash' | 'auth_provider' | 'status' | 'is_active' | 'deleted_at'
      >
    >(
      'SELECT id, password_hash, auth_provider, status, is_active, deleted_at FROM users WHERE id = $1 LIMIT 1',
      [userId],
    );

    if (userRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản người dùng.',
      );
    }

    const userRow = userRes.rows[0]!;
    if (
      userRow.status !== UserStatus.ACTIVE ||
      userRow.is_active === false ||
      Boolean(userRow.deleted_at)
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.PERMISSION_REVOKED,
        'Tài khoản đã bị khóa hoặc ngừng hoạt động.',
      );
    }

    const authProvider = (userRow.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
    if (authProvider !== AuthProvider.LOCAL) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.OAUTH_ONLY_ACCOUNT,
        'Tài khoản này đăng nhập qua Google/GitHub nên không có mật khẩu nội bộ để xác thực bước cao.',
      );
    }

    const stepUpHash = sha256Hex(userId);
    const priorFailures = await this.getScopedAttemptsSafe('stepup', stepUpHash);
    if (priorFailures >= STEPUP_MAX_FAILED_ATTEMPTS) {
      throw this.buildPasswordLockoutException(
        'Tài khoản tạm thời bị khóa xác nhận mật khẩu 15 phút do nhập sai quá 10 lần liên tiếp. Vui lòng thử lại sau.',
        STEPUP_MAX_FAILED_ATTEMPTS,
        STEPUP_LOCKOUT_TTL_SECONDS,
      );
    }

    if (!verifyPassword(currentPassword, userRow.password_hash)) {
      const failures = await this.incrementScopedAttemptsSafe(
        'stepup',
        stepUpHash,
        STEPUP_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= STEPUP_MAX_FAILED_ATTEMPTS) {
        throw this.buildPasswordLockoutException(
          'Tài khoản tạm thời bị khóa xác nhận mật khẩu 15 phút do nhập sai quá 10 lần liên tiếp. Vui lòng thử lại sau.',
          STEPUP_MAX_FAILED_ATTEMPTS,
          STEPUP_LOCKOUT_TTL_SECONDS,
        );
      }
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.STEP_UP_AUTH_REQUIRED,
        'Mật khẩu xác nhận không chính xác. Vui lòng kiểm tra lại.',
      );
    }
    await this.resetScopedAttemptsSafe('stepup', stepUpHash);

    return {
      verified: true,
      userId,
      verifiedAt: new Date().toISOString(),
    };
  }

  /**
   * Checks whether any non-deleted `SUPER_ADMIN` exists in `auth_db`.
   * Opens the First-Run Owner Claim Gate ONLY when `superAdminCount === 0`.
   */
  async getFirstRunStatus(): Promise<FirstRunStatusResponse> {
    const countRes = await this.db.query<{ cnt: string | number }>(
      `SELECT COUNT(*)::int AS cnt
       FROM users u
       INNER JOIN user_roles ur ON ur.user_id = u.id
       INNER JOIN roles r ON r.id = ur.role_id
       WHERE r.code = $1
         AND u.deleted_at IS NULL`,
      [Role.SUPER_ADMIN],
    );
    const superAdminCount = Number(countRes.rows[0]?.cnt ?? 0);
    const needsOwnerSetup = superAdminCount === 0;

    let agencyDisplayName: string = BRAND_IDENTITY.fullName;
    if (this.agencyVault) {
      try {
        const profile = await this.agencyVault.getPublicAgencyProfile();
        if (profile.agencyDisplayName) {
          agencyDisplayName = profile.agencyDisplayName;
        }
      } catch {
        // Fallback to default brand identity when vault is not yet initialized
      }
    }

    return {
      needsOwnerSetup,
      ownerClaimed: !needsOwnerSetup,
      agencyDisplayName,
    };
  }

  /**
   * One-way transactional First-Run Owner Activation:
   * - Acquires PostgreSQL transaction-scoped advisory lock (`pg_advisory_xact_lock`)
   * - Fails closed with `403 OWNER_ALREADY_CLAIMED` if any non-deleted `SUPER_ADMIN` exists
   * - Creates `SUPER_ADMIN`, generates 8 `TV-XXXX-XXXX` emergency recovery codes (storing ONLY SHA-256 hashes)
   * - Persists `agencyDisplayName` & `sellerLegalName` into the `legal_einvoice` AES-256-GCM vault
   */
  async claimFirstRunOwner(
    input: FirstRunClaimOwnerRequest,
    req: Request,
    res: Response,
  ): Promise<FirstRunClaimOwnerResponse> {
    assertStrongPassword(input.password);

    const email = input.email.trim().toLowerCase();
    const fullName = input.fullName.trim();
    const phone = input.phone?.trim() || null;
    const agencyDisplayName =
      input.agencyDisplayName?.trim() ||
      input.agencyLegalName?.trim() ||
      input.sellerLegalName?.trim() ||
      BRAND_IDENTITY.fullName;
    const sellerLegalName =
      input.sellerLegalName?.trim() ||
      input.agencyLegalName?.trim() ||
      input.agencyDisplayName?.trim() ||
      'CÔNG TY TNHH THỜI TRANG TRYVIBE FASHION STORE';

    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    // Ensure canonical RBAC roles & permissions exist even on an unbootstrapped clean DB
    const roleCheck = await this.db.query<{ id: string }>(
      'SELECT id FROM roles WHERE code = $1 LIMIT 1',
      [Role.SUPER_ADMIN],
    );
    if (roleCheck.rows.length === 0) {
      await syncRbacRolesAndPermissions(
        this.db as unknown as Parameters<typeof syncRbacRolesAndPermissions>[0],
      );
    }

    const { plaintextCodes, storedCodes } = generateEmergencyRecoveryCodes(8, 'TV');
    const userId = crypto.randomUUID();
    const passwordHash = hashPassword(input.password);
    const referralCode = deterministicReferralCode(`${userId}:${email}`);

    const ownerSummary = await this.db.transaction(async (tx) => {
      await tx.query('SELECT pg_advisory_xact_lock($1)', [FIRST_RUN_ADVISORY_LOCK_KEY]);

      const superAdminRoleRes = await tx.query<{ id: string }>(
        'SELECT id FROM roles WHERE code = $1 FOR UPDATE',
        [Role.SUPER_ADMIN],
      );
      if (superAdminRoleRes.rows.length === 0) {
        throw new Error('SUPER_ADMIN role missing from roles table.');
      }
      const superAdminRoleId = superAdminRoleRes.rows[0]!.id;

      const existingOwnerRes = await tx.query<{ id: string }>(
        `SELECT u.id
         FROM users u
         INNER JOIN user_roles ur ON ur.user_id = u.id
         INNER JOIN roles r ON r.id = ur.role_id
         WHERE r.code = $1
           AND u.deleted_at IS NULL
         LIMIT 1`,
        [Role.SUPER_ADMIN],
      );
      if (existingOwnerRes.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.OWNER_ALREADY_CLAIMED,
          'Tài khoản Chủ đại lý đã được kích hoạt trước đó. Màn hình kích hoạt lần đầu đã khóa vĩnh viễn.',
        );
      }

      const conflictEmailRes = await tx.query<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1',
        [email],
      );
      if (conflictEmailRes.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Địa chỉ Email này đã tồn tại trong hệ thống.',
        );
      }

      if (phone) {
        const conflictPhoneRes = await tx.query<{ id: string }>(
          'SELECT id FROM users WHERE phone = $1 LIMIT 1',
          [phone],
        );
        if (conflictPhoneRes.rows.length > 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            'Số điện thoại này đã được sử dụng trong hệ thống.',
          );
        }
      }

      await tx.query(
        `INSERT INTO users (
           id, email, phone, password_hash, full_name, status, is_active, deleted_at,
           must_change_password, password_changed_at,
           mfa_enabled, permission_version, loyalty_tier, cod_trust_score, supplier_id,
           referral_code
         ) VALUES (
           $1, $2, $3, $4, $5, $6, TRUE, NULL,
           FALSE, NOW(),
           FALSE, 1, $7, 100, NULL,
           $8
         )`,
        [
          userId,
          email,
          phone,
          passwordHash,
          fullName,
          UserStatus.ACTIVE,
          LoyaltyTier.BRONZE,
          referralCode,
        ],
      );

      await tx.query(
        `INSERT INTO user_roles (user_id, role_id)
         VALUES ($1, $2)
         ON CONFLICT (user_id, role_id) DO NOTHING`,
        [userId, superAdminRoleId],
      );

      // Persist ONLY SHA-256 hashes of the 8 TV-XXXX-XXXX emergency recovery codes
      await tx.query(
        `INSERT INTO two_factor_auth (
           user_id, method, totp_secret_encrypted, recovery_codes_jsonb, verified_at
         ) VALUES ($1, 'EMAIL_OTP', NULL, $2::jsonb, NULL)
         ON CONFLICT (user_id) DO UPDATE
         SET recovery_codes_jsonb = EXCLUDED.recovery_codes_jsonb`,
        [userId, JSON.stringify(storedCodes)],
      );

      await tx.query(
        `INSERT INTO tryon_quotas (user_id, daily_limit, used_today, reset_at)
         VALUES ($1, $2, 0, NOW() + INTERVAL '1 day')
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, getDailyTryOnLimitForTier(LoyaltyTier.BRONZE)],
      );

      await tx.query(
        `INSERT INTO loyalty_wallets (
           user_id, available_points, pending_points, lifetime_earned_points,
           lifetime_spent_points, lifetime_spend_vnd, current_tier, tier_updated_at
         ) VALUES ($1, 0, 0, 0, 0, 0, $2, NOW())
         ON CONFLICT (user_id) DO NOTHING`,
        [userId, LoyaltyTier.BRONZE],
      );

      if (this.agencyVault) {
        await this.agencyVault.updateGroup(
          {
            group: 'legal_einvoice',
            input: {
              skipLiveVerify: true,
              clearSecretFields: [],
              payload: {
                agencyDisplayName,
                sellerLegalName,
                billingEmail: email,
                ...(phone ? { hotlinePhone: phone } : {}),
              },
            },
            actorId: userId,
            actorEmail: email,
            correlationId,
            ipAddress,
          },
          tx,
        );
      }

      const summary = await this.loadUserSummaryById(userId, tx, true);
      if (!summary) {
        throw new Error('Failed to load newly activated SUPER_ADMIN owner.');
      }

      await this.audit.record(
        {
          actorId: userId,
          actorEmail: email,
          actorType: AuditActorType.USER,
          action: 'FIRST_RUN_OWNER_CLAIMED',
          resourceType: 'user',
          resourceId: userId,
          afterJsonb: {
            email,
            fullName,
            phone,
            role: Role.SUPER_ADMIN,
            agencyDisplayName,
            sellerLegalName,
            emergencyRecoveryCodesIssued: plaintextCodes.length,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return summary;
    });

    await this.redis.setUserPermissionVersion(ownerSummary.id, ownerSummary.permissionVersion);
    await this.redis.setUserLocked(ownerSummary.id, false);

    const { accessToken, csrfToken, refreshToken } = await this.createFreshSessionAndTokens({
      user: ownerSummary,
      mfaVerified: true,
      req,
      res,
    });
    const includeRefreshToken = this.isMobileClientRequest(req);

    return {
      session: {
        accessToken,
        csrfToken,
        ...(includeRefreshToken ? { refreshToken } : {}),
        mfaRequired: false,
        user: ownerSummary,
      },
      emergencyRecoveryCodes: plaintextCodes,
    };
  }

  /**
   * Resets an account password offline/online using a one-time `TV-XXXX-XXXX` Emergency Recovery Code
   * (without requiring Gmail SMTP to be configured). Consumes the code atomically and revokes all sessions.
   */
  async resetPasswordWithRecoveryCode(
    input: EmergencyRecoveryResetPasswordRequest,
    req: Request,
    res?: Response,
  ): Promise<EmergencyRecoveryResetPasswordResponse> {
    const email = input.email.trim().toLowerCase();
    const ipAddress = this.getClientIp(req) || '127.0.0.1';
    const correlationId = getCorrelationIdFromRequest(req);

    await this.enforceForgotPasswordRateLimit(`rec_ip:${ipAddress}`, FORGOT_PASSWORD_IP_LIMIT);
    await this.enforceForgotPasswordRateLimit(
      `rec_email:${sha256Hex(email)}`,
      FORGOT_PASSWORD_EMAIL_LIMIT,
    );

    assertStrongPassword(input.newPassword);

    const normalizedCandidate = normalizeRecoveryCode(input.recoveryCode);
    const candidateHashNormalized = sha256Hex(normalizedCandidate);
    const candidateHashRawUpper = sha256Hex(input.recoveryCode.trim().toUpperCase());
    const newPasswordHash = hashPassword(input.newPassword);

    const txResult = await this.db.transaction(async (tx) => {
      const userRes = await tx.query<UserDbRow>(
        'SELECT * FROM users WHERE LOWER(email) = LOWER($1) FOR UPDATE',
        [email],
      );
      if (userRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.UNAUTHORIZED,
          ErrorCode.RECOVERY_CODE_INVALID,
          'Email hoặc Mã khôi phục khẩn cấp không chính xác, hoặc mã này đã được sử dụng.',
        );
      }

      const userRow = userRes.rows[0]!;
      if (
        userRow.status !== UserStatus.ACTIVE ||
        userRow.is_active === false ||
        Boolean(userRow.deleted_at)
      ) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.PERMISSION_REVOKED,
          'Tài khoản đã bị khóa hoặc vô hiệu hóa.',
        );
      }

      const authProvider = (userRow.auth_provider ?? AuthProvider.LOCAL).toUpperCase();
      if (authProvider !== AuthProvider.LOCAL) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.OAUTH_ONLY_ACCOUNT,
          'Tài khoản đăng nhập qua Google/GitHub không sử dụng mật khẩu nội bộ.',
        );
      }

      const tfaRes = await tx.query<TwoFactorRow>(
        'SELECT * FROM two_factor_auth WHERE user_id = $1 FOR UPDATE',
        [userRow.id],
      );
      if (tfaRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.UNAUTHORIZED,
          ErrorCode.RECOVERY_CODE_INVALID,
          'Email hoặc Mã khôi phục khẩn cấp không chính xác, hoặc mã này đã được sử dụng.',
        );
      }

      const recoveryCodes = parseRecoveryCodes(tfaRes.rows[0]!.recovery_codes_jsonb);
      const matchedIdx = recoveryCodes.findIndex(
        (entry) =>
          !entry.used &&
          (constantTimeEqualString(entry.hash, candidateHashNormalized) ||
            constantTimeEqualString(entry.hash, candidateHashRawUpper)),
      );

      if (matchedIdx === -1) {
        throw new ApiDomainException(
          HttpStatus.UNAUTHORIZED,
          ErrorCode.RECOVERY_CODE_INVALID,
          'Email hoặc Mã khôi phục khẩn cấp không chính xác, hoặc mã này đã được sử dụng.',
        );
      }

      // Single-use consumption
      recoveryCodes[matchedIdx]!.used = true;
      const remainingRecoveryCodes = recoveryCodes.filter((entry) => !entry.used).length;

      await tx.query(
        'UPDATE two_factor_auth SET recovery_codes_jsonb = $1::jsonb WHERE user_id = $2',
        [JSON.stringify(recoveryCodes), userRow.id],
      );

      const updatedUserRes = await tx.query<{ permission_version: number }>(
        `UPDATE users
         SET password_hash = $1,
             must_change_password = FALSE,
             password_changed_at = NOW(),
             permission_version = permission_version + 1,
             updated_at = NOW()
         WHERE id = $2
         RETURNING permission_version`,
        [newPasswordHash, userRow.id],
      );

      const revokedSessions = await tx.query<{
        token_family_id: string;
        last_access_jti: string | null;
      }>(
        `UPDATE auth_sessions
         SET revoked = TRUE
         WHERE user_id = $1 AND revoked = FALSE
         RETURNING token_family_id, last_access_jti`,
        [userRow.id],
      );

      const nextPermissionVersion = Number(
        updatedUserRes.rows[0]?.permission_version ?? Number(userRow.permission_version) + 1,
      );

      await this.audit.record(
        {
          actorId: userRow.id,
          actorEmail: userRow.email,
          actorType: AuditActorType.USER,
          action: 'PASSWORD_RESET_BY_RECOVERY_CODE',
          resourceType: 'user',
          resourceId: userRow.id,
          afterJsonb: {
            remainingRecoveryCodes,
            permissionVersion: nextPermissionVersion,
            revokedSessionsCount: revokedSessions.rows.length,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return {
        userId: userRow.id,
        email: userRow.email,
        fullName: userRow.full_name ?? 'Quý khách',
        permissionVersion: nextPermissionVersion,
        sessions: revokedSessions.rows,
        remainingRecoveryCodes,
      };
    });

    await this.revokeAllSessionsInRedis(
      txResult.userId,
      txResult.permissionVersion,
      txResult.sessions,
    );
    if (res) {
      this.clearAuthCookies(req, res);
    }

    await this.notifyPasswordChangedNonFatal({
      userId: txResult.userId,
      to: txResult.email,
      fullName: txResult.fullName,
      ipAddress,
      flowLabelVi: 'Khôi phục mật khẩu bằng Mã khẩn cấp (Recovery Code)',
    });

    return {
      reset: true,
      remainingRecoveryCodes: txResult.remainingRecoveryCodes,
      message:
        'Khôi phục mật khẩu bằng Mã khẩn cấp thành công. Toàn bộ phiên đăng nhập cũ đã được đăng xuất; vui lòng đăng nhập bằng mật khẩu mới.',
    };
  }

  /**
   * Regenerates 8 fresh `TV-XXXX-XXXX` Emergency Recovery Codes after Step-Up Password verification,
   * invalidating any previously issued unused recovery codes while preserving existing TOTP config.
   */
  async regenerateMyRecoveryCodes(
    userId: string,
    currentPassword: string,
    req: Request,
  ): Promise<RegenerateRecoveryCodesResponse> {
    await this.verifyStepUpPassword(userId, currentPassword);

    const { plaintextCodes, storedCodes } = generateEmergencyRecoveryCodes(8, 'TV');
    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);
    const generatedAt = new Date().toISOString();

    await this.db.transaction(async (tx) => {
      const userRes = await tx.query<Pick<UserDbRow, 'id' | 'email'>>(
        'SELECT id, email FROM users WHERE id = $1 FOR UPDATE',
        [userId],
      );
      if (userRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy tài khoản người dùng.',
        );
      }

      await tx.query(
        `INSERT INTO two_factor_auth (
           user_id, method, totp_secret_encrypted, recovery_codes_jsonb, verified_at
         ) VALUES ($1, 'EMAIL_OTP', NULL, $2::jsonb, NULL)
         ON CONFLICT (user_id) DO UPDATE
         SET recovery_codes_jsonb = EXCLUDED.recovery_codes_jsonb`,
        [userId, JSON.stringify(storedCodes)],
      );

      await this.audit.record(
        {
          actorId: userId,
          actorEmail: userRes.rows[0]!.email,
          actorType: AuditActorType.USER,
          action: 'RECOVERY_CODES_REGENERATED',
          resourceType: 'two_factor_auth',
          resourceId: userId,
          afterJsonb: {
            issuedCount: plaintextCodes.length,
            generatedAt,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );
    });

    return {
      emergencyRecoveryCodes: plaintextCodes,
      generatedAt,
    };
  }

  /**
   * Self-service profile update for any authenticated user (`fullName`, `phone`, `email`).
   * Changing `email` requires `currentPassword` step-up verification.
   */
  async updateMyProfile(
    userId: string,
    input: UpdateMyAccountProfileRequest,
    req: Request,
    mfaVerifiedOverride?: boolean,
  ): Promise<ExtendedUserSummaryDto> {
    const userRes = await this.db.query<UserDbRow>(
      'SELECT * FROM users WHERE id = $1 LIMIT 1',
      [userId],
    );
    if (userRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản người dùng.',
      );
    }

    const current = userRes.rows[0]!;
    const rolesRes = await this.db.query<{ code: string }>(
      `SELECT r.code
       FROM roles r
       INNER JOIN user_roles ur ON ur.role_id = r.id
       WHERE ur.user_id = $1`,
      [userId],
    );
    const userRoles = rolesRes.rows
      .map((r) => r.code)
      .filter((code): code is Role => VALID_ROLE_SET.has(code));
    const requiresMfa = isMfaRequiredForRoles(userRoles) || Boolean(current.mfa_enabled);
    if (requiresMfa && mfaVerifiedOverride !== true) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MFA_REQUIRED,
        'Tài khoản yêu cầu xác thực 2 lớp (2FA) trước khi cập nhật thông tin tài khoản.',
      );
    }

    const nextFullName =
      input.fullName !== undefined ? input.fullName.trim() : current.full_name;
    const nextPhone =
      input.phone !== undefined
        ? input.phone && input.phone.trim().length > 0
          ? input.phone.trim()
          : null
        : current.phone;
    const nextEmail =
      input.email !== undefined ? input.email.trim().toLowerCase() : current.email.toLowerCase();

    const emailChanged = nextEmail !== current.email.toLowerCase();
    if (emailChanged) {
      await this.verifyStepUpPassword(userId, input.currentPassword);

      const emailConflict = await this.db.query<{ id: string }>(
        'SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2 LIMIT 1',
        [nextEmail, userId],
      );
      if (emailConflict.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Địa chỉ Email mới đã được sử dụng bởi một tài khoản khác.',
        );
      }
    }

    if (nextPhone && nextPhone !== current.phone) {
      const phoneConflict = await this.db.query<{ id: string }>(
        'SELECT id FROM users WHERE phone = $1 AND id <> $2 LIMIT 1',
        [nextPhone, userId],
      );
      if (phoneConflict.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          'Số điện thoại mới đã được sử dụng bởi một tài khoản khác.',
        );
      }
    }

    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    return this.db.transaction(async (tx) => {
      await tx.query(
        `UPDATE users
         SET full_name = $1,
             phone = $2,
             email = $3,
             updated_at = NOW()
         WHERE id = $4`,
        [nextFullName, nextPhone, nextEmail, userId],
      );

      const updatedSummary = await this.loadUserSummaryById(userId, tx, mfaVerifiedOverride);
      if (!updatedSummary) {
        throw new Error('Failed to reload profile after update.');
      }

      await this.audit.record(
        {
          actorId: userId,
          actorEmail: updatedSummary.email,
          actorType: AuditActorType.USER,
          action: 'MY_PROFILE_UPDATED',
          resourceType: 'user',
          resourceId: userId,
          beforeJsonb: {
            fullName: current.full_name,
            email: current.email,
            phone: current.phone,
          },
          afterJsonb: {
            fullName: updatedSummary.fullName,
            email: updatedSummary.email,
            phone: updatedSummary.phone,
            emailChanged,
          },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return updatedSummary;
    });
  }

  async setupTotp(
    authUser: JwtAccessPayload,
    options?: { mfaVerified?: boolean },
  ): Promise<TotpSetupResponse> {
    const callerMfaVerified =
      options?.mfaVerified !== undefined
        ? options.mfaVerified === true && authUser.mfaVerified === true
        : authUser.mfaVerified === true;

    return this.db.transaction(async (tx) => {
      const userRes = await tx.query<Pick<UserDbRow, 'id' | 'mfa_enabled'>>(
        'SELECT id, mfa_enabled FROM users WHERE id = $1 FOR UPDATE',
        [authUser.sub],
      );
      if (userRes.rows.length === 0) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy thông tin người dùng.',
        );
      }

      const twoFactorRes = await tx.query<Pick<TwoFactorRow, 'user_id' | 'method' | 'verified_at'>>(
        'SELECT user_id, method, verified_at FROM two_factor_auth WHERE user_id = $1 FOR UPDATE',
        [authUser.sub],
      );

      const userMfaEnabled = Boolean(userRes.rows[0].mfa_enabled);
      const hasVerifiedTwoFactor = Boolean(twoFactorRes.rows[0]?.verified_at);

      if ((userMfaEnabled || hasVerifiedTwoFactor) && !callerMfaVerified) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          'MFA_ALREADY_ENABLED',
          'Tài khoản đã kích hoạt xác thực 2 lớp (2FA). Vui lòng xác minh 2FA hiện tại trước khi thiết lập lại TOTP.',
          {
            mfaEnabled: userMfaEnabled,
            hasVerifiedTwoFactor,
          },
        );
      }

      const secret = generateTotpSecret(20);
      const encryptedSecret = encryptTotpSecret(secret, this.config.security.mfaEncryptionKey);
      const { plaintextCodes, storedCodes } = generateRecoveryCodes(8);
      const otpauthUri = buildOtpAuthUri(authUser.email, secret, 'TryVibe Fashion Store');
      const qrSvgDataUrl = buildQrSvgDataUrl(otpauthUri, secret);

      await tx.query(
        `INSERT INTO two_factor_auth (user_id, method, totp_secret_encrypted, recovery_codes_jsonb, verified_at)
         VALUES ($1, 'TOTP', $2, $3::jsonb, NULL)
         ON CONFLICT (user_id) DO UPDATE
         SET method = 'TOTP',
             totp_secret_encrypted = EXCLUDED.totp_secret_encrypted,
             recovery_codes_jsonb = EXCLUDED.recovery_codes_jsonb,
             verified_at = NULL`,
        [authUser.sub, encryptedSecret, JSON.stringify(storedCodes)],
      );

      return {
        secret,
        otpauthUri,
        qrSvgDataUrl,
        recoveryCodes: plaintextCodes,
      };
    });
  }

  private async getTotpFailedAttemptsSafe(userId: string): Promise<number> {
    return typeof this.redis.getTotpFailedAttempts === 'function'
      ? this.redis.getTotpFailedAttempts(userId)
      : 0;
  }

  private async incrementTotpFailedAttemptsSafe(
    userId: string,
    ttlSeconds: number = TOTP_LOCKOUT_TTL_SECONDS,
  ): Promise<number> {
    return typeof this.redis.incrementTotpFailedAttempts === 'function'
      ? this.redis.incrementTotpFailedAttempts(userId, ttlSeconds)
      : 0;
  }

  private async resetTotpFailedAttemptsSafe(userId: string): Promise<void> {
    if (typeof this.redis.resetTotpFailedAttempts === 'function') {
      await this.redis.resetTotpFailedAttempts(userId);
    }
  }

  private async getLastTotpCounterSafe(stepKey: string): Promise<number | null> {
    return typeof this.redis.getLastTotpCounter === 'function'
      ? this.redis.getLastTotpCounter(stepKey)
      : null;
  }

  private async setLastTotpCounterSafe(
    stepKey: string,
    counter: number,
    ttlSeconds: number = TOTP_REPLAY_TTL_SECONDS,
  ): Promise<void> {
    if (typeof this.redis.setLastTotpCounter === 'function') {
      await this.redis.setLastTotpCounter(stepKey, counter, ttlSeconds);
    }
  }

  private async getEmailOtpCooldownRemainingSecondsSafe(userId: string): Promise<number> {
    return typeof this.redis.getEmailOtpCooldownRemainingSeconds === 'function'
      ? this.redis.getEmailOtpCooldownRemainingSeconds(userId)
      : 0;
  }

  private async setEmailOtpCooldownSafe(
    userId: string,
    ttlSeconds: number = EMAIL_OTP_COOLDOWN_SECONDS,
  ): Promise<void> {
    if (typeof this.redis.setEmailOtpCooldown === 'function') {
      await this.redis.setEmailOtpCooldown(userId, ttlSeconds);
    }
  }

  private buildPasswordLockoutException(
    message: string,
    maxAttempts: number,
    retryAfterSeconds: number,
  ): ApiDomainException {
    return new ApiDomainException(HttpStatus.TOO_MANY_REQUESTS, ErrorCode.RATE_LIMITED, message, {
      maxAttempts,
      retryAfterSeconds,
    });
  }

  private async getScopedAttemptsSafe(scope: 'login' | 'stepup', keyHash: string): Promise<number> {
    if (typeof this.redis.getScopedAttempts === 'function') {
      return this.redis.getScopedAttempts(scope, keyHash);
    }
    const localKey = `${scope}:${keyHash}`;
    const entry = this.localScopedAttempts.get(localKey);
    if (!entry || entry.expiresAtMs <= Date.now()) {
      this.localScopedAttempts.delete(localKey);
      return 0;
    }
    return entry.count;
  }

  private async incrementScopedAttemptsSafe(
    scope: 'login' | 'stepup',
    keyHash: string,
    ttlSeconds: number,
  ): Promise<number> {
    if (typeof this.redis.incrementScopedAttempts === 'function') {
      return this.redis.incrementScopedAttempts(scope, keyHash, ttlSeconds);
    }
    const localKey = `${scope}:${keyHash}`;
    const now = Date.now();
    const existing = this.localScopedAttempts.get(localKey);
    const active = existing && existing.expiresAtMs > now ? existing : null;
    const next = {
      count: (active?.count ?? 0) + 1,
      expiresAtMs: active?.expiresAtMs ?? now + ttlSeconds * 1000,
    };
    this.localScopedAttempts.set(localKey, next);
    if (this.localScopedAttempts.size > 2000) {
      for (const [k, v] of this.localScopedAttempts) {
        if (v.expiresAtMs <= now) this.localScopedAttempts.delete(k);
      }
    }
    return next.count;
  }

  private async resetScopedAttemptsSafe(scope: 'login' | 'stepup', keyHash: string): Promise<void> {
    this.localScopedAttempts.delete(`${scope}:${keyHash}`);
    if (typeof this.redis.resetScopedAttempts === 'function') {
      await this.redis.resetScopedAttempts(scope, keyHash);
    }
  }

  private buildTotpLockoutException(): ApiDomainException {
    return new ApiDomainException(
      HttpStatus.TOO_MANY_REQUESTS,
      ErrorCode.RATE_LIMITED,
      'Bạn đã nhập sai mã 2FA quá số lần cho phép (5 lần). Vui lòng thử lại sau 15 phút.',
      {
        maxAttempts: TOTP_MAX_FAILED_ATTEMPTS,
        retryAfterSeconds: TOTP_LOCKOUT_TTL_SECONDS,
      },
    );
  }

  async verifyTotp(
    authUser: JwtAccessPayload,
    code: string,
    req: Request,
    res: Response,
    providedRefreshToken?: string,
  ): Promise<TwoFactorVerifyResponse> {
    const existingFailures = await this.getTotpFailedAttemptsSafe(authUser.sub);
    if (existingFailures >= TOTP_MAX_FAILED_ATTEMPTS) {
      throw this.buildTotpLockoutException();
    }

    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    const verified = await this.db.transaction(async (tx) => {
      const ok = await this.tryVerifyTotpOrRecoveryInTx(tx, authUser.sub, code.trim());
      if (!ok) {
        return false;
      }

      await tx.query(`UPDATE two_factor_auth SET verified_at = NOW() WHERE user_id = $1`, [
        authUser.sub,
      ]);
      await tx.query(`UPDATE users SET mfa_enabled = TRUE, updated_at = NOW() WHERE id = $1`, [
        authUser.sub,
      ]);

      await this.audit.record(
        {
          actorId: authUser.sub,
          actorEmail: authUser.email,
          actorType: AuditActorType.USER,
          action: 'MFA_TOTP_VERIFIED',
          resourceType: 'two_factor_auth',
          resourceId: authUser.sub,
          afterJsonb: { method: 'TOTP', mfaVerified: true },
          correlationId,
          ipAddress,
        },
        tx,
      );

      return true;
    });

    if (!verified) {
      const failures = await this.incrementTotpFailedAttemptsSafe(
        authUser.sub,
        TOTP_LOCKOUT_TTL_SECONDS,
      );
      if (failures >= TOTP_MAX_FAILED_ATTEMPTS) {
        throw this.buildTotpLockoutException();
      }
      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Mã TOTP hoặc mã khôi phục không hợp lệ.',
        { attemptsRemaining: Math.max(0, TOTP_MAX_FAILED_ATTEMPTS - failures) },
      );
    }

    await this.resetTotpFailedAttemptsSafe(authUser.sub);
    return this.upgradeSessionToMfaVerified(authUser, req, res, providedRefreshToken);
  }

  async sendEmailOtp(
    authUser: JwtAccessPayload,
    purpose: string = 'MFA_LOGIN',
  ): Promise<{ sent: boolean; maskedEmail: string; expiresInSeconds: number; purpose: string }> {
    const userRes = await this.db.query<Pick<UserDbRow, 'id' | 'email' | 'full_name'>>(
      'SELECT id, email, full_name FROM users WHERE id = $1',
      [authUser.sub],
    );
    if (userRes.rows.length === 0) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản người dùng.',
      );
    }

    const tfaRes = await this.db.query<Pick<TwoFactorRow, 'method' | 'verified_at'>>(
      'SELECT method, verified_at FROM two_factor_auth WHERE user_id = $1 LIMIT 1',
      [authUser.sub],
    );
    const existingTfa = tfaRes.rows[0];
    if (
      existingTfa &&
      existingTfa.method === 'TOTP' &&
      Boolean(existingTfa.verified_at) &&
      authUser.mfaVerified !== true
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MFA_REQUIRED,
        'Tài khoản đã kích hoạt xác thực TOTP. Không thể hạ cấp sang Email OTP khi chưa xác thực 2FA.',
      );
    }

    const user = userRes.rows[0];
    const cooldownRemaining = await this.getEmailOtpCooldownRemainingSecondsSafe(user.id);
    if (cooldownRemaining > 0) {
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        `Vui lòng chờ ${cooldownRemaining} giây trước khi yêu cầu gửi lại mã OTP Email.`,
        {
          retryAfterSeconds: cooldownRemaining,
          cooldownSeconds: EMAIL_OTP_COOLDOWN_SECONDS,
        },
      );
    }

    const otpCode = generateNumericOtp(6);
    const ttlSeconds = EMAIL_OTP_TTL_SECONDS;

    await this.setEmailOtpCooldownSafe(user.id, EMAIL_OTP_COOLDOWN_SECONDS);
    await this.redis.setEmailOtp(user.id, otpCode, ttlSeconds);

    try {
      await this.mail.sendEmailOtp({
        to: user.email,
        fullName: user.full_name,
        otpCode,
        purpose,
      });
    } catch (error) {
      throw new ApiDomainException(
        HttpStatus.SERVICE_UNAVAILABLE,
        ErrorCode.DEPENDENCY_UNAVAILABLE,
        'Không thể gửi email OTP qua máy chủ SMTP lúc này.',
        { detail: error instanceof Error ? error.message : String(error) },
      );
    }

    return {
      sent: true,
      maskedEmail: maskEmail(user.email),
      expiresInSeconds: ttlSeconds,
      purpose,
    };
  }

  async verifyEmailOtp(
    authUser: JwtAccessPayload,
    code: string,
    req: Request,
    res: Response,
    providedRefreshToken?: string,
  ): Promise<TwoFactorVerifyResponse> {
    const preCheckTfa = await this.db.query<Pick<TwoFactorRow, 'method' | 'verified_at'>>(
      'SELECT method, verified_at FROM two_factor_auth WHERE user_id = $1 LIMIT 1',
      [authUser.sub],
    );
    const preTfaRow = preCheckTfa.rows[0];
    if (
      preTfaRow &&
      preTfaRow.method === 'TOTP' &&
      Boolean(preTfaRow.verified_at) &&
      authUser.mfaVerified !== true
    ) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.MFA_REQUIRED,
        'Tài khoản đã kích hoạt xác thực TOTP. Không thể hạ cấp sang Email OTP khi chưa xác thực 2FA.',
      );
    }

    // Atomically increment attempt counter & enforce strict 5-attempt lockout BEFORE returning validation errors
    const attempts = await this.redis.incrementEmailOtpAttempts(
      authUser.sub,
      EMAIL_OTP_TTL_SECONDS,
    );
    if (attempts > EMAIL_OTP_MAX_ATTEMPTS) {
      await this.redis.deleteEmailOtp(authUser.sub);
      throw new ApiDomainException(
        HttpStatus.TOO_MANY_REQUESTS,
        ErrorCode.RATE_LIMITED,
        'Bạn đã nhập sai mã OTP Email quá số lần cho phép (5 lần). Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
        { maxAttempts: EMAIL_OTP_MAX_ATTEMPTS },
      );
    }

    const normalized = code.replace(/\s+/g, '');
    const expectedOtp = await this.redis.getEmailOtp(authUser.sub);

    if (
      !expectedOtp ||
      normalized.length === 0 ||
      !constantTimeEqualString(normalized, expectedOtp)
    ) {
      if (attempts >= EMAIL_OTP_MAX_ATTEMPTS) {
        await this.redis.deleteEmailOtp(authUser.sub);
        throw new ApiDomainException(
          HttpStatus.TOO_MANY_REQUESTS,
          ErrorCode.RATE_LIMITED,
          'Bạn đã nhập sai mã OTP Email quá số lần cho phép (5 lần). Mã hiện tại đã bị vô hiệu hóa, vui lòng yêu cầu mã mới.',
          { maxAttempts: EMAIL_OTP_MAX_ATTEMPTS },
        );
      }

      throw new ApiDomainException(
        HttpStatus.UNAUTHORIZED,
        ErrorCode.UNAUTHORIZED,
        'Mã OTP Email không đúng hoặc đã hết hạn.',
        { attemptsRemaining: Math.max(0, EMAIL_OTP_MAX_ATTEMPTS - attempts) },
      );
    }

    await Promise.all([
      this.redis.deleteEmailOtp(authUser.sub),
      this.redis.resetEmailOtpAttempts(authUser.sub),
    ]);

    const correlationId = getCorrelationIdFromRequest(req);
    const ipAddress = this.getClientIp(req);

    await this.db.transaction(async (tx) => {
      const lockedTfaRes = await tx.query<Pick<TwoFactorRow, 'method' | 'verified_at'>>(
        'SELECT method, verified_at FROM two_factor_auth WHERE user_id = $1 FOR UPDATE',
        [authUser.sub],
      );
      const lockedTfa = lockedTfaRes.rows[0];
      if (
        lockedTfa &&
        lockedTfa.method === 'TOTP' &&
        Boolean(lockedTfa.verified_at) &&
        authUser.mfaVerified !== true
      ) {
        throw new ApiDomainException(
          HttpStatus.FORBIDDEN,
          ErrorCode.MFA_REQUIRED,
          'Tài khoản đã kích hoạt xác thực TOTP. Không thể hạ cấp sang Email OTP khi chưa xác thực 2FA.',
        );
      }

      await tx.query(
        `INSERT INTO two_factor_auth (user_id, method, totp_secret_encrypted, recovery_codes_jsonb, verified_at)
         VALUES ($1, 'EMAIL_OTP', NULL, '[]'::jsonb, NOW())
         ON CONFLICT (user_id) DO UPDATE
         SET method = 'EMAIL_OTP',
             verified_at = NOW()`,
        [authUser.sub],
      );

      await tx.query(`UPDATE users SET mfa_enabled = TRUE, updated_at = NOW() WHERE id = $1`, [
        authUser.sub,
      ]);

      await this.audit.record(
        {
          actorId: authUser.sub,
          actorEmail: authUser.email,
          actorType: AuditActorType.USER,
          action: 'MFA_EMAIL_OTP_VERIFIED',
          resourceType: 'two_factor_auth',
          resourceId: authUser.sub,
          afterJsonb: { method: 'EMAIL_OTP', mfaVerified: true },
          correlationId,
          ipAddress,
        },
        tx,
      );
    });

    return this.upgradeSessionToMfaVerified(authUser, req, res, providedRefreshToken);
  }

  private async tryVerifyTotpOrRecovery(userId: string, candidateCode: string): Promise<boolean> {
    return this.db.transaction((tx) =>
      this.tryVerifyTotpOrRecoveryInTx(tx, userId, candidateCode),
    );
  }

  private async tryVerifyTotpOrRecoveryInTx(
    tx: AtelierDbExecutor,
    userId: string,
    candidateCode: string,
  ): Promise<boolean> {
    const res = await tx.query<TwoFactorRow>(
      'SELECT * FROM two_factor_auth WHERE user_id = $1 FOR UPDATE',
      [userId],
    );
    if (res.rows.length === 0) {
      return false;
    }

    const row = res.rows[0];
    if (row.totp_secret_encrypted) {
      try {
        const secret = decryptTotpSecret(
          row.totp_secret_encrypted,
          this.config.security.mfaEncryptionKey,
        );
        const matchedStep = verifyTotpCodeWithStep(secret, candidateCode, 1);
        if (matchedStep !== null) {
          const stepKey = `${userId}:${sha256Hex(secret).slice(0, 12)}`;
          const lastUsedStep = await this.getLastTotpCounterSafe(stepKey);
          if (lastUsedStep !== null && matchedStep <= lastUsedStep) {
            return false;
          }
          await this.setLastTotpCounterSafe(stepKey, matchedStep, TOTP_REPLAY_TTL_SECONDS);
          return true;
        }
      } catch {
        // Continue to check recovery codes
      }
    }

    const recoveryCodes = parseRecoveryCodes(row.recovery_codes_jsonb);
    const normalizedHash = sha256Hex(normalizeRecoveryCode(candidateCode));
    const rawUpperHash = sha256Hex(candidateCode.trim().toUpperCase());
    const idx = recoveryCodes.findIndex(
      (entry) =>
        !entry.used &&
        (constantTimeEqualString(entry.hash, normalizedHash) ||
          constantTimeEqualString(entry.hash, rawUpperHash)),
    );
    if (idx !== -1) {
      recoveryCodes[idx].used = true;
      await tx.query(
        'UPDATE two_factor_auth SET recovery_codes_jsonb = $1::jsonb WHERE user_id = $2',
        [JSON.stringify(recoveryCodes), userId],
      );
      return true;
    }

    return false;
  }

  private async clearPasswordResetArtifacts(
    emailHash: string,
    rawRecord?: string | null,
  ): Promise<void> {
    const deletions: Promise<void>[] = [this.redis.deletePasswordResetKey(`email:${emailHash}`)];
    if (rawRecord) {
      try {
        const parsed = JSON.parse(rawRecord) as Partial<StoredPasswordResetRecord>;
        if (parsed.codeHash) {
          deletions.push(
            this.redis.deletePasswordResetKey(`email_code:${emailHash}:${parsed.codeHash}`),
          );
        }
        if (parsed.tokenHash) {
          deletions.push(
            this.redis.deletePasswordResetKey(`email_tok:${emailHash}:${parsed.tokenHash}`),
          );
        }
      } catch {
        // Ignore malformed JSON during cleanup
      }
    }
    await Promise.all(deletions);
  }

  private async upgradeSessionToMfaVerified(
    authUser: JwtAccessPayload,
    req: Request,
    res: Response,
    providedRefreshToken?: string,
  ): Promise<TwoFactorVerifyResponse> {
    const userSummary = await this.loadUserSummaryById(authUser.sub, undefined, true);
    if (!userSummary) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy tài khoản.',
      );
    }

    const activeSession = await this.findActiveSessionForUpgrade(
      authUser,
      req,
      providedRefreshToken,
    );
    let accessToken: string;
    let csrfToken: string;
    let refreshToken: string;

    if (activeSession) {
      const rotated = await this.rotateSessionAtomic({
        previousSession: activeSession,
        user: userSummary,
        mfaVerified: true,
        req,
        res,
      });
      accessToken = rotated.accessToken;
      csrfToken = rotated.csrfToken;
      refreshToken = rotated.refreshToken;
    } else {
      const created = await this.createFreshSessionAndTokens({
        user: userSummary,
        mfaVerified: true,
        req,
        res,
      });
      accessToken = created.accessToken;
      csrfToken = created.csrfToken;
      refreshToken = created.refreshToken;
    }

    await this.redis.setUserPermissionVersion(userSummary.id, userSummary.permissionVersion);
    const cookieRefresh = this.getCookie(req, REFRESH_COOKIE_NAME);
    const bodyRefresh = providedRefreshToken?.trim() || this.extractBodyRefreshToken(req);
    const includeRefreshToken =
      this.isMobileClientRequest(req) && (!cookieRefresh || Boolean(bodyRefresh));
    if (includeRefreshToken) {
      this.validateMobileOriginIfPresent(req);
    }

    return {
      accessToken,
      csrfToken,
      ...(includeRefreshToken ? { refreshToken } : {}),
      mfaVerified: true,
      user: userSummary,
    };
  }

  private async findActiveSessionForUpgrade(
    authUser: JwtAccessPayload,
    req: Request,
    providedRefreshToken?: string,
  ): Promise<AuthSessionRow | null> {
    const cookieRefresh = this.getCookie(req, REFRESH_COOKIE_NAME);
    const bodyRefresh = this.isMobileClientRequest(req)
      ? providedRefreshToken?.trim() || this.extractBodyRefreshToken(req)
      : null;
    const rawRefresh = cookieRefresh || bodyRefresh;
    if (rawRefresh) {
      const hash = sha256Hex(rawRefresh);
      const byRefresh = await this.db.query<AuthSessionRow>(
        `SELECT * FROM auth_sessions
         WHERE refresh_token_hash = $1 AND user_id = $2 AND revoked = FALSE AND expires_at > NOW()
         LIMIT 1`,
        [hash, authUser.sub],
      );
      if (byRefresh.rows.length > 0) {
        return byRefresh.rows[0];
      }
    }

    const accessJti = authUser.jti?.trim() || '';
    if (accessJti) {
      const byJti = await this.db.query<AuthSessionRow>(
        `SELECT * FROM auth_sessions
         WHERE last_access_jti = $1 AND user_id = $2 AND revoked = FALSE AND expires_at > NOW()
         ORDER BY created_at DESC
         LIMIT 1`,
        [accessJti, authUser.sub],
      );
      if (byJti.rows.length > 0) {
        return byJti.rows[0];
      }
    }

    // Never hijack an unrelated device's session via blind ORDER BY created_at DESC LIMIT 1
    // when session context (refresh token or access-token JTI) was provided.
    if (rawRefresh || accessJti) {
      return null;
    }

    const latest = await this.db.query<AuthSessionRow>(
      `SELECT * FROM auth_sessions
       WHERE user_id = $1 AND revoked = FALSE AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [authUser.sub],
    );
    return latest.rows[0] ?? null;
  }

  assertLoginAllowedForRoles(roles: readonly Role[]): void {
    if (!isLoginAllowedForRoles(roles)) {
      throw new ApiDomainException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Cổng Đối tác (Partner Portal) đã ngừng hoạt động theo Kiến trúc 2 Portals. Tài khoản mang vai trò SUPPLIER không được phép đăng nhập hoặc cấp phiên mới.',
        { roles },
      );
    }
  }

  private async createFreshSessionAndTokens(params: {
    user: UserSummaryDto;
    mfaVerified: boolean;
    mfaRequired?: boolean;
    req: Request;
    res: Response;
  }): Promise<{ accessToken: string; csrfToken: string; refreshToken: string }> {
    const { user, mfaVerified, mfaRequired = false, req, res } = params;
    this.assertLoginAllowedForRoles(user.roles);
    const refreshToken = generateOpaqueToken(48);
    const refreshTokenHash = sha256Hex(refreshToken);
    const tokenFamilyId = crypto.randomUUID();
    const csrfToken = generateCsrfToken();

    const { token: accessToken, payload } = this.jwks.signAccessToken({
      sub: user.id,
      email: user.email,
      roles: user.roles,
      permissions: user.permissions,
      permissionVersion: user.permissionVersion,
      mfaVerified,
      mfaRequired: Boolean(mfaRequired && !mfaVerified),
      supplierId: user.supplierId,
      loyaltyTier: user.loyaltyTier,
    });

    const expiresAt = new Date(Date.now() + this.config.jwt.refreshTtlSeconds * 1000);
    const userAgent =
      typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'].slice(0, 255) : null;
    const ipAddress = this.getClientIp(req);

    await this.db.query(
      `INSERT INTO auth_sessions (
        id, user_id, refresh_token_hash, token_family_id, csrf_token, last_access_jti,
        device_info, ip_address, mfa_verified, expires_at, revoked, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, NOW())`,
      [
        crypto.randomUUID(),
        user.id,
        refreshTokenHash,
        tokenFamilyId,
        csrfToken,
        payload.jti,
        userAgent,
        ipAddress,
        mfaVerified,
        expiresAt.toISOString(),
      ],
    );

    this.setAuthCookies(req, res, refreshToken, csrfToken);
    return { accessToken, csrfToken, refreshToken };
  }

  async createOAuthSessionPayload(params: {
    user: UserSummaryDto;
    mfaVerified: boolean;
    mfaRequired: boolean;
    ipAddress?: string | null;
    userAgent?: string | null;
  }): Promise<{
    sessionId: string;
    refreshToken: string;
    csrfToken: string;
    loginResponse: LoginResponse;
  }> {
    const { user, mfaVerified, mfaRequired, ipAddress, userAgent } = params;
    this.assertLoginAllowedForRoles(user.roles);
    const sessionId = crypto.randomUUID();
    const refreshToken = generateOpaqueToken(48);
    const refreshTokenHash = sha256Hex(refreshToken);
    const tokenFamilyId = crypto.randomUUID();
    const csrfToken = generateCsrfToken();

    const { token: accessToken, payload } = this.jwks.signAccessToken({
      sub: user.id,
      email: user.email,
      roles: user.roles,
      permissions: user.permissions,
      permissionVersion: user.permissionVersion,
      mfaVerified,
      mfaRequired: Boolean(mfaRequired && !mfaVerified),
      supplierId: user.supplierId,
      loyaltyTier: user.loyaltyTier,
    });

    const expiresAt = new Date(Date.now() + this.config.jwt.refreshTtlSeconds * 1000);

    await this.db.query(
      `INSERT INTO auth_sessions (
        id, user_id, refresh_token_hash, token_family_id, csrf_token, last_access_jti,
        device_info, ip_address, mfa_verified, expires_at, revoked, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, NOW())`,
      [
        sessionId,
        user.id,
        refreshTokenHash,
        tokenFamilyId,
        csrfToken,
        payload.jti,
        userAgent ? userAgent.slice(0, 255) : null,
        ipAddress ? ipAddress.slice(0, 64) : '127.0.0.1',
        mfaVerified,
        expiresAt.toISOString(),
      ],
    );

    const userWithMfa: UserSummaryDto = {
      ...user,
      mfaVerified,
    };

    return {
      sessionId,
      refreshToken,
      csrfToken,
      loginResponse: {
        accessToken,
        csrfToken,
        mfaRequired,
        user: userWithMfa,
      },
    };
  }

  applyOAuthCookies(req: Request, res: Response, refreshToken: string, csrfToken: string): void {
    this.setAuthCookies(req, res, refreshToken, csrfToken);
  }

  private async rotateSessionAtomic(params: {
    previousSession: AuthSessionRow;
    user: UserSummaryDto;
    mfaVerified: boolean;
    mfaRequired?: boolean;
    req: Request;
    res: Response;
  }): Promise<{ accessToken: string; csrfToken: string; refreshToken: string }> {
    const { previousSession, user, mfaVerified, mfaRequired = false, req, res } = params;
    const newRefreshToken = generateOpaqueToken(48);
    const newRefreshTokenHash = sha256Hex(newRefreshToken);
    const newCsrfToken = generateCsrfToken();

    const { token: accessToken, payload } = this.jwks.signAccessToken({
      sub: user.id,
      email: user.email,
      roles: user.roles,
      permissions: user.permissions,
      permissionVersion: user.permissionVersion,
      mfaVerified,
      mfaRequired: Boolean(mfaRequired && !mfaVerified),
      supplierId: user.supplierId,
      loyaltyTier: user.loyaltyTier,
    });

    const expiresAt = new Date(Date.now() + this.config.jwt.refreshTtlSeconds * 1000);
    const userAgent =
      typeof req.headers['user-agent'] === 'string'
        ? req.headers['user-agent'].slice(0, 255)
        : previousSession.device_info;
    const ipAddress = this.getClientIp(req);

    const rotatedOk = await this.db.transaction(async (tx) => {
      const updated = await tx.query<{ id: string }>(
        `UPDATE auth_sessions
         SET revoked = TRUE
         WHERE id = $1 AND revoked = FALSE
         RETURNING id`,
        [previousSession.id],
      );
      if (updated.rows.length === 0) {
        return false;
      }

      await tx.query(
        `INSERT INTO auth_sessions (
          id, user_id, refresh_token_hash, token_family_id, csrf_token, last_access_jti,
          device_info, ip_address, mfa_verified, expires_at, revoked, created_at
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, FALSE, NOW())`,
        [
          crypto.randomUUID(),
          user.id,
          newRefreshTokenHash,
          previousSession.token_family_id,
          newCsrfToken,
          payload.jti,
          userAgent,
          ipAddress,
          mfaVerified,
          expiresAt.toISOString(),
        ],
      );
      return true;
    });

    if (!rotatedOk) {
      await this.handleTokenReuseAttack(previousSession, req, res);
    }

    this.setAuthCookies(req, res, newRefreshToken, newCsrfToken);
    return { accessToken, csrfToken: newCsrfToken, refreshToken: newRefreshToken };
  }

  private async handleTokenReuseAttack(
    session: AuthSessionRow,
    req: Request,
    res: Response,
  ): Promise<never> {
    const familySessions = await this.db.query<{ id: string; last_access_jti: string | null }>(
      'SELECT id, last_access_jti FROM auth_sessions WHERE token_family_id = $1',
      [session.token_family_id],
    );

    await this.db.query(
      'UPDATE auth_sessions SET revoked = TRUE WHERE token_family_id = $1',
      [session.token_family_id],
    );

    await this.redis.revokeTokenFamily(
      session.token_family_id,
      this.config.jwt.refreshTtlSeconds,
    );

    for (const row of familySessions.rows) {
      if (row.last_access_jti) {
        await this.redis.revokeJti(row.last_access_jti, this.config.jwt.accessTtlSeconds);
      }
    }

    await this.audit.record({
      actorId: session.user_id,
      actorType: AuditActorType.SYSTEM,
      action: 'TOKEN_REUSE_DETECTED',
      resourceType: 'auth_session',
      resourceId: session.token_family_id,
      beforeJsonb: {
        replayedSessionId: session.id,
        tokenFamilyId: session.token_family_id,
      },
      afterJsonb: {
        familyRevoked: true,
        revokedSessionCount: familySessions.rows.length,
      },
      correlationId: getCorrelationIdFromRequest(req),
      ipAddress: this.getClientIp(req),
    });

    this.clearAuthCookies(req, res);

    throw new ApiDomainException(
      HttpStatus.UNAUTHORIZED,
      ErrorCode.TOKEN_REUSE_DETECTED,
      'Phát hiện tái sử dụng refresh token đã xoay vòng! Toàn bộ phiên trong chuỗi token đã bị thu hồi ngay lập tức.',
    );
  }

  private isProductionEnv(): boolean {
    return (
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '') ||
      isProductionRuntime('', process.env.APP_ENV)
    );
  }

  private getClientIp(req: Request): string {
    return extractClientIp(req, this.config.security.trustedProxyCidrs);
  }

  private hasTrustedHttpsOriginHeader(req: Request): boolean {
    const rawOrigin = req.headers?.origin;
    if (typeof rawOrigin !== 'string') {
      return false;
    }
    const normalized = rawOrigin.trim().replace(/\/+$/, '');
    return normalized.toLowerCase().startsWith('https://') && this.isOriginAllowed(normalized);
  }

  private setAuthCookies(
    req: Request,
    res: Response,
    refreshToken: string,
    csrfToken: string,
  ): void {
    const secure =
      this.isProductionEnv() ||
      isHttpsRequest(req, this.config.security.trustedProxyCidrs) ||
      this.hasTrustedHttpsOriginHeader(req);
    const maxAgeMs = this.config.jwt.refreshTtlSeconds * 1000;

    res.cookie(REFRESH_COOKIE_NAME, refreshToken, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure,
      maxAge: maxAgeMs,
    });

    res.cookie(CSRF_COOKIE_NAME, csrfToken, {
      httpOnly: false,
      sameSite: 'lax',
      path: '/',
      secure,
      maxAge: maxAgeMs,
    });
  }

  private clearAuthCookies(req: Request, res: Response): void {
    const secure =
      this.isProductionEnv() ||
      isHttpsRequest(req, this.config.security.trustedProxyCidrs) ||
      this.hasTrustedHttpsOriginHeader(req);
    res.clearCookie(REFRESH_COOKIE_NAME, {
      httpOnly: true,
      sameSite: 'lax',
      path: '/',
      secure,
    });
    res.clearCookie(CSRF_COOKIE_NAME, {
      httpOnly: false,
      sameSite: 'lax',
      path: '/',
      secure,
    });
  }

  private getCookie(req: Request, name: string): string | null {
    return extractCookieFromRequest(req, name);
  }

  private extractRequestOrigin(req: Request): string | null {
    const rawOrigin = req.headers.origin;
    if (typeof rawOrigin === 'string' && rawOrigin.trim().length > 0) {
      return rawOrigin.trim().replace(/\/+$/, '');
    }

    const rawReferer = req.headers.referer;
    if (typeof rawReferer === 'string' && rawReferer.trim().length > 0) {
      try {
        return new URL(rawReferer).origin;
      } catch {
        return null;
      }
    }

    return null;
  }

  isOriginAllowed(origin: string): boolean {
    const normalized = origin.trim().replace(/\/+$/, '');
    if (this.config.security.allowedOrigins.includes(normalized)) {
      return true;
    }
    return isAllowedNonProdRemoteAuthOrigin(
      normalized,
      this.config.nodeEnv,
      this.config.appEnv ?? process.env.APP_ENV,
    );
  }
}
