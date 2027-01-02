import { HttpStatus, Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ErrorCode } from '@atelier/contracts';
import { createRedisClient, type AtelierRedisClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { ApiDomainException } from '../common/api-exception';
import {
  AUTH_CONFIG_TOKEN,
  isProductionRuntime,
  type AuthCustomerConfig,
} from '../config/env';

const PERM_VER_PREFIX = 'user:perm_ver:';
const LOCKED_PREFIX = 'user:locked:';
const REVOKED_JTI_PREFIX = 'revoked_jti:';
const REVOKED_FAMILY_PREFIX = 'revoked_family:';
const EMAIL_OTP_PREFIX = 'mfa:email_otp:';
const EMAIL_OTP_ATTEMPTS_PREFIX = 'mfa:email_otp_attempts:';
const EMAIL_OTP_COOLDOWN_PREFIX = 'mfa:email_otp_cooldown:';
const TOTP_ATTEMPTS_PREFIX = 'mfa:totp_attempts:';
const TOTP_LAST_STEP_PREFIX = 'mfa:totp_last_step:';
const PASSWORD_RESET_PREFIX = 'auth:pwd_reset:';
const PASSWORD_RESET_ATTEMPTS_PREFIX = 'auth:pwd_reset_attempts:';
const LOGIN_ATTEMPTS_PREFIX = 'auth:login_attempts:';
const STEPUP_ATTEMPTS_PREFIX = 'auth:stepup_attempts:';
const FORGOT_PWD_RL_PREFIX = 'auth:forgot_pwd_rl:';
const OAUTH_STATE_PREFIX = 'oauth:state:';
const OAUTH_TICKET_PREFIX = 'oauth:ticket:';
export const USER_PROFILE_CACHE_PREFIXES = [
  'user:profile:',
  'user:loyalty_tier:',
  'auth:me:',
  'auth:user:',
  'auth:checkout-profile:',
  'customer:profile:',
  'customer:loyalty:',
  'bff:user:',
  'bff:user:profile:',
  'bff:auth:me:',
  'bff:checkout-profile:',
  'bff:customer:loyalty:',
] as const;
export const MAX_REDIS_FALLBACK_MAP_ENTRIES = 2_048;

class BoundedExpiringMap<T> {
  private readonly store = new Map<string, { value: T; expiresAtMs: number }>();

  constructor(private readonly maxEntries: number = MAX_REDIS_FALLBACK_MAP_ENTRIES) {}

  get size(): number {
    return this.store.size;
  }

  getEntry(key: string, nowMs: number = Date.now()): { value: T; expiresAtMs: number } | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      return undefined;
    }
    if (entry.expiresAtMs <= nowMs) {
      this.store.delete(key);
      return undefined;
    }
    return entry;
  }

  get(key: string, nowMs: number = Date.now()): T | undefined {
    return this.getEntry(key, nowMs)?.value;
  }

  set(key: string, value: T, expiresAtMs: number, nowMs: number = Date.now()): void {
    if (expiresAtMs <= nowMs) {
      this.store.delete(key);
      return;
    }
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      for (const [k, v] of this.store) {
        if (v.expiresAtMs <= nowMs) {
          this.store.delete(k);
        }
      }
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAtMs });
  }

  delete(key: string): boolean {
    return this.store.delete(key);
  }
}

@Injectable()
export class AuthRedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('@atelier/auth-customer:redis');
  private readonly client: AtelierRedisClient;
  private readonly fallbackOtpStore = new BoundedExpiringMap<string>();
  private readonly fallbackOtpAttemptsStore = new BoundedExpiringMap<number>();
  private readonly fallbackOtpCooldownStore = new BoundedExpiringMap<number>();
  private readonly fallbackTotpAttemptsStore = new BoundedExpiringMap<number>();
  private readonly fallbackTotpLastStepStore = new BoundedExpiringMap<number>();
  private readonly fallbackPasswordResetStore = new BoundedExpiringMap<string>();
  private readonly fallbackPasswordResetAttemptsStore = new BoundedExpiringMap<number>();
  private readonly fallbackScopedAttemptsStore = new BoundedExpiringMap<number>();
  private readonly fallbackOAuthStateStore = new BoundedExpiringMap<string>();
  private readonly fallbackOAuthTicketStore = new BoundedExpiringMap<string>();

  constructor(@Inject(AUTH_CONFIG_TOKEN) private readonly config: AuthCustomerConfig) {
    this.client = createRedisClient({
      url: this.config.redis.url,
      ...(this.config.redis.password ? { password: this.config.redis.password } : {}),
    });
  }

  async onModuleInit(): Promise<void> {
    const ok = await this.ping();
    if (ok) {
      this.logger.info({ redisUrl: this.config.redis.url }, 'Connected to Redis session/RBAC store');
    } else {
      this.logger.warn(
        { redisUrl: this.config.redis.url },
        'Redis not reachable during auth-customer startup; will retry lazily',
      );
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.client.quit();
  }

  async ping(): Promise<boolean> {
    return this.client.ping();
  }

  async setUserPermissionVersion(userId: string, version: number): Promise<void> {
    try {
      await this.client.set(`${PERM_VER_PREFIX}${userId}`, String(version));
    } catch (error) {
      this.logger.warn({ err: error, userId, version }, 'Failed to sync user permission_version to Redis');
    }
  }

  async getUserPermissionVersion(userId: string): Promise<number | null> {
    try {
      const raw = await this.client.get(`${PERM_VER_PREFIX}${userId}`);
      if (raw === null) {
        return null;
      }
      const parsed = Number.parseInt(raw, 10);
      return Number.isInteger(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async setUserLocked(userId: string, locked: boolean): Promise<void> {
    try {
      const key = `${LOCKED_PREFIX}${userId}`;
      if (locked) {
        await this.client.set(key, '1');
      } else {
        await this.client.del(key);
      }
    } catch (error) {
      this.logger.warn({ err: error, userId, locked }, 'Failed to sync user locked flag to Redis');
    }
  }

  private isProdRuntime(): boolean {
    return (
      isProductionRuntime(this.config.nodeEnv, this.config.appEnv ?? '') ||
      isProductionRuntime('', process.env.APP_ENV)
    );
  }

  private async getRevocationFlag(key: string): Promise<boolean> {
    const isProd = this.isProdRuntime();
    try {
      if (isProd) {
        const ok = await this.client.connect();
        if (!ok || !this.client.isConnected()) {
          throw new Error('Redis revocation store unavailable');
        }
      }
      const val = await this.client.get(key);
      return val === '1';
    } catch (error) {
      if (isProd) {
        this.logger.error(
          { err: error, key },
          'Redis revocation store unavailable in production — failing closed',
        );
        throw new ApiDomainException(
          HttpStatus.SERVICE_UNAVAILABLE,
          ErrorCode.DEPENDENCY_UNAVAILABLE,
          'Hệ thống kiểm tra phiên đăng nhập (Redis) tạm thời gián đoạn; từ chối truy cập theo cơ chế fail-closed.',
        );
      }
      return false;
    }
  }

  async isUserLocked(userId: string): Promise<boolean> {
    return this.getRevocationFlag(`${LOCKED_PREFIX}${userId}`);
  }

  async revokeJti(jti: string, ttlSeconds: number = 900): Promise<void> {
    try {
      await this.client.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', Math.max(60, ttlSeconds));
    } catch (error) {
      this.logger.warn({ err: error, jti }, 'Failed to store revoked_jti in Redis');
    }
  }

  async isJtiRevoked(jti: string): Promise<boolean> {
    return this.getRevocationFlag(`${REVOKED_JTI_PREFIX}${jti}`);
  }

  async revokeTokenFamily(tokenFamilyId: string, ttlSeconds: number = 7 * 24 * 60 * 60): Promise<void> {
    try {
      await this.client.set(`${REVOKED_FAMILY_PREFIX}${tokenFamilyId}`, '1', ttlSeconds);
    } catch (error) {
      this.logger.warn({ err: error, tokenFamilyId }, 'Failed to store revoked_family in Redis');
    }
  }

  async isTokenFamilyRevoked(tokenFamilyId: string): Promise<boolean> {
    return this.getRevocationFlag(`${REVOKED_FAMILY_PREFIX}${tokenFamilyId}`);
  }

  async setEmailOtp(userId: string, code: string, ttlSeconds: number = 300): Promise<void> {
    const key = `${EMAIL_OTP_PREFIX}${userId}`;
    try {
      await this.client.set(key, code, ttlSeconds);
      this.fallbackOtpStore.delete(userId);
    } catch (error) {
      this.logger.warn({ err: error, userId }, 'Redis unavailable for email OTP; using memory fallback');
      this.fallbackOtpStore.set(userId, code, Date.now() + ttlSeconds * 1000);
    }
    await this.resetEmailOtpAttempts(userId);
  }

  async incrementEmailOtpAttempts(userId: string, ttlSeconds: number = 300): Promise<number> {
    const key = `${EMAIL_OTP_ATTEMPTS_PREFIX}${userId}`;
    try {
      const next = await this.client.incr(key, ttlSeconds);
      this.fallbackOtpAttemptsStore.delete(userId);
      return next;
    } catch {
      const now = Date.now();
      const existing = this.fallbackOtpAttemptsStore.getEntry(userId, now);
      const nextCount = existing ? existing.value + 1 : 1;
      const expiresAtMs = existing ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackOtpAttemptsStore.set(userId, nextCount, expiresAtMs, now);
      return nextCount;
    }
  }

  async getEmailOtpAttempts(userId: string): Promise<number> {
    const key = `${EMAIL_OTP_ATTEMPTS_PREFIX}${userId}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackOtpAttemptsStore.get(userId) ?? 0;
  }

  async resetEmailOtpAttempts(userId: string): Promise<void> {
    this.fallbackOtpAttemptsStore.delete(userId);
    try {
      await this.client.del(`${EMAIL_OTP_ATTEMPTS_PREFIX}${userId}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async getEmailOtp(userId: string): Promise<string | null> {
    const key = `${EMAIL_OTP_PREFIX}${userId}`;
    try {
      const val = await this.client.get(key);
      if (val !== null) {
        return val;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackOtpStore.get(userId) ?? null;
  }

  async deleteEmailOtp(userId: string): Promise<void> {
    this.fallbackOtpStore.delete(userId);
    try {
      await this.client.del(`${EMAIL_OTP_PREFIX}${userId}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async setEmailOtpCooldown(userId: string, ttlSeconds: number = 60): Promise<void> {
    const now = Date.now();
    const expiresAtMs = now + ttlSeconds * 1000;
    const key = `${EMAIL_OTP_COOLDOWN_PREFIX}${userId}`;
    try {
      await this.client.set(key, String(expiresAtMs), ttlSeconds);
      this.fallbackOtpCooldownStore.delete(userId);
    } catch {
      this.fallbackOtpCooldownStore.set(userId, expiresAtMs, expiresAtMs, now);
    }
  }

  async getEmailOtpCooldownRemainingSeconds(userId: string): Promise<number> {
    const now = Date.now();
    const key = `${EMAIL_OTP_COOLDOWN_PREFIX}${userId}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const expiresAtMs = Number.parseInt(raw, 10);
        if (Number.isFinite(expiresAtMs) && expiresAtMs > now) {
          return Math.max(1, Math.ceil((expiresAtMs - now) / 1000));
        }
        return 0;
      }
    } catch {
      // Fallback below
    }

    const fallbackExpiresAtMs = this.fallbackOtpCooldownStore.get(userId, now);
    if (!fallbackExpiresAtMs) {
      return 0;
    }
    return Math.max(1, Math.ceil((fallbackExpiresAtMs - now) / 1000));
  }

  async clearEmailOtpCooldown(userId: string): Promise<void> {
    this.fallbackOtpCooldownStore.delete(userId);
    try {
      await this.client.del(`${EMAIL_OTP_COOLDOWN_PREFIX}${userId}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async incrementTotpFailedAttempts(
    userId: string,
    ttlSeconds: number = 900,
  ): Promise<number> {
    const key = `${TOTP_ATTEMPTS_PREFIX}${userId}`;
    try {
      const next = await this.client.incr(key, ttlSeconds);
      this.fallbackTotpAttemptsStore.delete(userId);
      return next;
    } catch {
      const now = Date.now();
      const existing = this.fallbackTotpAttemptsStore.getEntry(userId, now);
      const nextCount = existing ? existing.value + 1 : 1;
      const expiresAtMs = existing ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackTotpAttemptsStore.set(userId, nextCount, expiresAtMs, now);
      return nextCount;
    }
  }

  async getTotpFailedAttempts(userId: string): Promise<number> {
    const key = `${TOTP_ATTEMPTS_PREFIX}${userId}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackTotpAttemptsStore.get(userId) ?? 0;
  }

  async resetTotpFailedAttempts(userId: string): Promise<void> {
    this.fallbackTotpAttemptsStore.delete(userId);
    try {
      await this.client.del(`${TOTP_ATTEMPTS_PREFIX}${userId}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async setLastTotpCounter(
    stepKey: string,
    counter: number,
    ttlSeconds: number = 120,
  ): Promise<void> {
    const key = `${TOTP_LAST_STEP_PREFIX}${stepKey}`;
    try {
      await this.client.set(key, String(counter), ttlSeconds);
      this.fallbackTotpLastStepStore.delete(stepKey);
    } catch {
      this.fallbackTotpLastStepStore.set(stepKey, counter, Date.now() + ttlSeconds * 1000);
    }
  }

  async getLastTotpCounter(stepKey: string): Promise<number | null> {
    const key = `${TOTP_LAST_STEP_PREFIX}${stepKey}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        return Number.isSafeInteger(parsed) ? parsed : null;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackTotpLastStepStore.get(stepKey) ?? null;
  }

  async setPasswordResetKey(
    keySuffix: string,
    value: string,
    ttlSeconds: number = 600,
  ): Promise<void> {
    const redisKey = `${PASSWORD_RESET_PREFIX}${keySuffix}`;
    try {
      await this.client.set(redisKey, value, ttlSeconds);
      this.fallbackPasswordResetStore.delete(keySuffix);
    } catch (error) {
      this.logger.warn(
        { err: error, keySuffix },
        'Redis unavailable for password reset token; using memory fallback',
      );
      this.fallbackPasswordResetStore.set(keySuffix, value, Date.now() + ttlSeconds * 1000);
    }
  }

  async getPasswordResetKey(keySuffix: string): Promise<string | null> {
    const redisKey = `${PASSWORD_RESET_PREFIX}${keySuffix}`;
    try {
      const val = await this.client.get(redisKey);
      if (val !== null) {
        return val;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackPasswordResetStore.get(keySuffix) ?? null;
  }

  async deletePasswordResetKey(keySuffix: string): Promise<void> {
    this.fallbackPasswordResetStore.delete(keySuffix);
    try {
      await this.client.del(`${PASSWORD_RESET_PREFIX}${keySuffix}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async incrementPasswordResetAttempts(
    emailHash: string,
    ttlSeconds: number = 600,
  ): Promise<number> {
    const key = `${PASSWORD_RESET_ATTEMPTS_PREFIX}${emailHash}`;
    try {
      const next = await this.client.incr(key, ttlSeconds);
      this.fallbackPasswordResetAttemptsStore.delete(emailHash);
      return next;
    } catch {
      const now = Date.now();
      const existing = this.fallbackPasswordResetAttemptsStore.getEntry(emailHash, now);
      const nextCount = existing ? existing.value + 1 : 1;
      const expiresAtMs = existing ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackPasswordResetAttemptsStore.set(emailHash, nextCount, expiresAtMs, now);
      return nextCount;
    }
  }

  async getPasswordResetAttempts(emailHash: string): Promise<number> {
    const key = `${PASSWORD_RESET_ATTEMPTS_PREFIX}${emailHash}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      }
    } catch {
      // Fallback below
    }

    return this.fallbackPasswordResetAttemptsStore.get(emailHash) ?? 0;
  }

  async resetPasswordResetAttempts(emailHash: string): Promise<void> {
    this.fallbackPasswordResetAttemptsStore.delete(emailHash);
    try {
      await this.client.del(`${PASSWORD_RESET_ATTEMPTS_PREFIX}${emailHash}`);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  private resolveScopedAttemptPrefix(scope: 'login' | 'stepup' | 'forgot_pwd'): string {
    if (scope === 'login') return LOGIN_ATTEMPTS_PREFIX;
    if (scope === 'stepup') return STEPUP_ATTEMPTS_PREFIX;
    return FORGOT_PWD_RL_PREFIX;
  }

  async incrementScopedAttempts(
    scope: 'login' | 'stepup' | 'forgot_pwd',
    keyHash: string,
    ttlSeconds: number = 900,
  ): Promise<number> {
    const key = `${this.resolveScopedAttemptPrefix(scope)}${keyHash}`;
    try {
      const next = await this.client.incr(key, ttlSeconds);
      this.fallbackScopedAttemptsStore.delete(key);
      return next;
    } catch {
      const now = Date.now();
      const existing = this.fallbackScopedAttemptsStore.getEntry(key, now);
      const nextCount = existing ? existing.value + 1 : 1;
      const expiresAtMs = existing ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackScopedAttemptsStore.set(key, nextCount, expiresAtMs, now);
      return nextCount;
    }
  }

  async getScopedAttempts(
    scope: 'login' | 'stepup' | 'forgot_pwd',
    keyHash: string,
  ): Promise<number> {
    const key = `${this.resolveScopedAttemptPrefix(scope)}${keyHash}`;
    try {
      const raw = await this.client.get(key);
      if (raw !== null) {
        const parsed = Number.parseInt(raw, 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : 0;
      }
    } catch {
      // Fallback below
    }
    return this.fallbackScopedAttemptsStore.get(key) ?? 0;
  }

  async resetScopedAttempts(scope: 'login' | 'stepup', keyHash: string): Promise<void> {
    const key = `${this.resolveScopedAttemptPrefix(scope)}${keyHash}`;
    this.fallbackScopedAttemptsStore.delete(key);
    try {
      await this.client.del(key);
    } catch {
      // Ignore Redis cleanup failure
    }
  }

  async setOAuthState(
    state: string,
    payloadJson: string,
    ttlSeconds: number = 600,
  ): Promise<void> {
    const redisKey = `${OAUTH_STATE_PREFIX}${state}`;
    try {
      await this.client.set(redisKey, payloadJson, ttlSeconds);
      this.fallbackOAuthStateStore.delete(state);
    } catch (error) {
      this.logger.warn(
        { err: error },
        'Redis unavailable for OAuth state; using in-memory fallback',
      );
      this.fallbackOAuthStateStore.set(state, payloadJson, Date.now() + ttlSeconds * 1000);
    }
  }

  async consumeOAuthState(state: string): Promise<string | null> {
    const redisKey = `${OAUTH_STATE_PREFIX}${state}`;
    try {
      const value = await this.client.get(redisKey);
      if (value !== null) {
        const deleted = await this.client.del(redisKey);
        if (deleted >= 1) {
          this.fallbackOAuthStateStore.delete(state);
          return value;
        }
        return null;
      }
    } catch {
      // Fall through to in-memory fallback
    }

    const val = this.fallbackOAuthStateStore.get(state);
    this.fallbackOAuthStateStore.delete(state);
    return val ?? null;
  }

  async setOAuthTicket(
    ticket: string,
    payloadJson: string,
    ttlSeconds: number = 120,
  ): Promise<void> {
    const redisKey = `${OAUTH_TICKET_PREFIX}${ticket}`;
    try {
      await this.client.set(redisKey, payloadJson, ttlSeconds);
      this.fallbackOAuthTicketStore.delete(ticket);
    } catch (error) {
      this.logger.warn(
        { err: error },
        'Redis unavailable for OAuth ticket; using in-memory fallback',
      );
      this.fallbackOAuthTicketStore.set(ticket, payloadJson, Date.now() + ttlSeconds * 1000);
    }
  }

  async consumeOAuthTicket(ticket: string): Promise<string | null> {
    const redisKey = `${OAUTH_TICKET_PREFIX}${ticket}`;
    try {
      const value = await this.client.get(redisKey);
      if (value !== null) {
        const deleted = await this.client.del(redisKey);
        if (deleted >= 1) {
          this.fallbackOAuthTicketStore.delete(ticket);
          return value;
        }
        return null;
      }
    } catch {
      // Fall through to in-memory fallback
    }

    const val = this.fallbackOAuthTicketStore.get(ticket);
    this.fallbackOAuthTicketStore.delete(ticket);
    return val ?? null;
  }

  async flushUserProfileCache(userId: string): Promise<void> {
    const cleanId = userId.trim();
    if (!cleanId) {
      return;
    }
    const keys = USER_PROFILE_CACHE_PREFIXES.map((prefix) => `${prefix}${cleanId}`);
    try {
      await this.client.del(...keys);
    } catch (error) {
      this.logger.warn(
        { err: error, userId: cleanId },
        'Failed to flush cached user profile/loyalty Redis keys',
      );
    }
  }
}
