import { Inject, Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createRedisClient, type AtelierRedisClient } from '@atelier/db-client';
import { createLogger } from '@atelier/observability';
import { AUTH_CONFIG_TOKEN, type AuthCustomerConfig } from '../config/env';

const PERM_VER_PREFIX = 'user:perm_ver:';
const LOCKED_PREFIX = 'user:locked:';
const REVOKED_JTI_PREFIX = 'revoked_jti:';
const REVOKED_FAMILY_PREFIX = 'revoked_family:';
const EMAIL_OTP_PREFIX = 'mfa:email_otp:';
const EMAIL_OTP_ATTEMPTS_PREFIX = 'mfa:email_otp_attempts:';
const PASSWORD_RESET_PREFIX = 'auth:pwd_reset:';
const PASSWORD_RESET_ATTEMPTS_PREFIX = 'auth:pwd_reset_attempts:';
const OAUTH_STATE_PREFIX = 'oauth:state:';
const OAUTH_TICKET_PREFIX = 'oauth:ticket:';

@Injectable()
export class AuthRedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = createLogger('@atelier/auth-customer:redis');
  private readonly client: AtelierRedisClient;
  private readonly fallbackOtpStore = new Map<string, { code: string; expiresAtMs: number }>();
  private readonly fallbackOtpAttemptsStore = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  private readonly fallbackPasswordResetStore = new Map<
    string,
    { value: string; expiresAtMs: number }
  >();
  private readonly fallbackPasswordResetAttemptsStore = new Map<
    string,
    { count: number; expiresAtMs: number }
  >();
  private readonly fallbackOAuthStateStore = new Map<
    string,
    { value: string; expiresAtMs: number }
  >();
  private readonly fallbackOAuthTicketStore = new Map<
    string,
    { value: string; expiresAtMs: number }
  >();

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

  async isUserLocked(userId: string): Promise<boolean> {
    try {
      const val = await this.client.get(`${LOCKED_PREFIX}${userId}`);
      return val === '1';
    } catch {
      return false;
    }
  }

  async revokeJti(jti: string, ttlSeconds: number = 900): Promise<void> {
    try {
      await this.client.set(`${REVOKED_JTI_PREFIX}${jti}`, '1', Math.max(60, ttlSeconds));
    } catch (error) {
      this.logger.warn({ err: error, jti }, 'Failed to store revoked_jti in Redis');
    }
  }

  async isJtiRevoked(jti: string): Promise<boolean> {
    try {
      const val = await this.client.get(`${REVOKED_JTI_PREFIX}${jti}`);
      return val === '1';
    } catch {
      return false;
    }
  }

  async revokeTokenFamily(tokenFamilyId: string, ttlSeconds: number = 7 * 24 * 60 * 60): Promise<void> {
    try {
      await this.client.set(`${REVOKED_FAMILY_PREFIX}${tokenFamilyId}`, '1', ttlSeconds);
    } catch (error) {
      this.logger.warn({ err: error, tokenFamilyId }, 'Failed to store revoked_family in Redis');
    }
  }

  async isTokenFamilyRevoked(tokenFamilyId: string): Promise<boolean> {
    try {
      const val = await this.client.get(`${REVOKED_FAMILY_PREFIX}${tokenFamilyId}`);
      return val === '1';
    } catch {
      return false;
    }
  }

  async setEmailOtp(userId: string, code: string, ttlSeconds: number = 300): Promise<void> {
    const key = `${EMAIL_OTP_PREFIX}${userId}`;
    try {
      await this.client.set(key, code, ttlSeconds);
      this.fallbackOtpStore.delete(userId);
    } catch (error) {
      this.logger.warn({ err: error, userId }, 'Redis unavailable for email OTP; using memory fallback');
      this.fallbackOtpStore.set(userId, {
        code,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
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
      const existing = this.fallbackOtpAttemptsStore.get(userId);
      const nextCount = existing && existing.expiresAtMs > now ? existing.count + 1 : 1;
      const expiresAtMs =
        existing && existing.expiresAtMs > now ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackOtpAttemptsStore.set(userId, { count: nextCount, expiresAtMs });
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

    const fallback = this.fallbackOtpAttemptsStore.get(userId);
    if (!fallback) {
      return 0;
    }
    if (fallback.expiresAtMs <= Date.now()) {
      this.fallbackOtpAttemptsStore.delete(userId);
      return 0;
    }
    return fallback.count;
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

    const fallback = this.fallbackOtpStore.get(userId);
    if (!fallback) {
      return null;
    }
    if (fallback.expiresAtMs <= Date.now()) {
      this.fallbackOtpStore.delete(userId);
      return null;
    }
    return fallback.code;
  }

  async deleteEmailOtp(userId: string): Promise<void> {
    this.fallbackOtpStore.delete(userId);
    try {
      await this.client.del(`${EMAIL_OTP_PREFIX}${userId}`);
    } catch {
      // Ignore Redis cleanup failure
    }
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
      this.fallbackPasswordResetStore.set(keySuffix, {
        value,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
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

    const fallback = this.fallbackPasswordResetStore.get(keySuffix);
    if (!fallback) {
      return null;
    }
    if (fallback.expiresAtMs <= Date.now()) {
      this.fallbackPasswordResetStore.delete(keySuffix);
      return null;
    }
    return fallback.value;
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
      const existing = this.fallbackPasswordResetAttemptsStore.get(emailHash);
      const nextCount = existing && existing.expiresAtMs > now ? existing.count + 1 : 1;
      const expiresAtMs =
        existing && existing.expiresAtMs > now ? existing.expiresAtMs : now + ttlSeconds * 1000;
      this.fallbackPasswordResetAttemptsStore.set(emailHash, { count: nextCount, expiresAtMs });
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

    const fallback = this.fallbackPasswordResetAttemptsStore.get(emailHash);
    if (!fallback) {
      return 0;
    }
    if (fallback.expiresAtMs <= Date.now()) {
      this.fallbackPasswordResetAttemptsStore.delete(emailHash);
      return 0;
    }
    return fallback.count;
  }

  async resetPasswordResetAttempts(emailHash: string): Promise<void> {
    this.fallbackPasswordResetAttemptsStore.delete(emailHash);
    try {
      await this.client.del(`${PASSWORD_RESET_ATTEMPTS_PREFIX}${emailHash}`);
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
      this.fallbackOAuthStateStore.set(state, {
        value: payloadJson,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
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

    const fallback = this.fallbackOAuthStateStore.get(state);
    if (!fallback) {
      return null;
    }
    this.fallbackOAuthStateStore.delete(state);
    if (fallback.expiresAtMs <= Date.now()) {
      return null;
    }
    return fallback.value;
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
      this.fallbackOAuthTicketStore.set(ticket, {
        value: payloadJson,
        expiresAtMs: Date.now() + ttlSeconds * 1000,
      });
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

    const fallback = this.fallbackOAuthTicketStore.get(ticket);
    if (!fallback) {
      return null;
    }
    this.fallbackOAuthTicketStore.delete(ticket);
    if (fallback.expiresAtMs <= Date.now()) {
      return null;
    }
    return fallback.value;
  }
}
