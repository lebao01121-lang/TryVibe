import { describe, expect, it } from 'vitest';
import {
  HTTP_HEADERS,
  JwtAccessPayloadSchema,
  LoginResponseSchema,
  LoyaltyTier,
  MOBILE_CLIENT_PLATFORMS,
  RefreshResponseSchema,
  Role,
  UserStatus,
  isMobileClientPlatform,
} from './index';

describe('Multi-Platform Auth Contracts (Phase 1)', () => {
  const sampleUser = {
    id: 'user-1',
    email: 'customer@tryvibe.vn',
    fullName: 'Khách hàng TryVibe',
    status: UserStatus.ACTIVE,
    roles: [Role.CUSTOMER],
    permissions: [],
    permissionVersion: 1,
    mfaEnabled: false,
    supplierId: null,
    loyaltyTier: LoyaltyTier.BRONZE,
    createdAt: '2026-12-17T00:00:00.000Z',
  };

  it('defines CLIENT_PLATFORM header and MOBILE_CLIENT_PLATFORMS guard', () => {
    expect(HTTP_HEADERS.CLIENT_PLATFORM).toBe('x-client-platform');
    expect(MOBILE_CLIENT_PLATFORMS).toEqual(['mobile-capacitor', 'mobile-native']);

    expect(isMobileClientPlatform('mobile-capacitor')).toBe(true);
    expect(isMobileClientPlatform('mobile-native')).toBe(true);
    expect(isMobileClientPlatform(' MOBILE-CAPACITOR ')).toBe(true);
    expect(isMobileClientPlatform('web')).toBe(false);
    expect(isMobileClientPlatform('desktop-tauri')).toBe(false);
    expect(isMobileClientPlatform('')).toBe(false);
    expect(isMobileClientPlatform(undefined)).toBe(false);
    expect(isMobileClientPlatform(null)).toBe(false);
    expect(isMobileClientPlatform(['mobile-native'])).toBe(false);
  });

  it('keeps refreshToken strictly optional on LoginResponseSchema and RefreshResponseSchema', () => {
    // Web payloads (no refreshToken) remain 100% valid
    const webLogin = LoginResponseSchema.parse({
      accessToken: 'jwt-access-token',
      csrfToken: 'csrf-token-123',
      mfaRequired: false,
      user: sampleUser,
    });
    expect(webLogin.refreshToken).toBeUndefined();

    const webRefresh = RefreshResponseSchema.parse({
      accessToken: 'jwt-access-token-2',
      csrfToken: 'csrf-token-456',
    });
    expect(webRefresh.refreshToken).toBeUndefined();

    // Mobile payloads (with refreshToken >= 16 chars) are valid
    const mobileLogin = LoginResponseSchema.parse({
      accessToken: 'jwt-access-token',
      csrfToken: 'csrf-token-123',
      refreshToken: 'opaque_refresh_token_32_bytes_abcdef',
      mfaRequired: false,
      user: sampleUser,
    });
    expect(mobileLogin.refreshToken).toBe('opaque_refresh_token_32_bytes_abcdef');

    const mobileRefresh = RefreshResponseSchema.parse({
      accessToken: 'jwt-access-token-2',
      csrfToken: 'csrf-token-456',
      refreshToken: 'rotated_refresh_token_32_bytes_123456',
      mfaRequired: true,
      user: sampleUser,
    });
    expect(mobileRefresh.refreshToken).toBe('rotated_refresh_token_32_bytes_123456');
    expect(mobileRefresh.mfaRequired).toBe(true);
    expect(webRefresh.mfaRequired).toBeUndefined();

    // Too-short refreshToken is rejected
    expect(() =>
      RefreshResponseSchema.parse({
        accessToken: 'jwt-access-token',
        csrfToken: 'csrf-token',
        refreshToken: 'short',
      }),
    ).toThrow();
  });

  it('V-02: JwtAccessPayloadSchema defaults mfaRequired to false for legacy payloads and preserves explicit boolean values', () => {
    const baseClaims = {
      sub: 'user-1',
      email: 'staff@tryvibe.vn',
      roles: [Role.ORDER_STAFF],
      permissions: [],
      permissionVersion: 1,
      mfaVerified: false,
      supplierId: null,
      loyaltyTier: LoyaltyTier.MEMBER,
      jti: 'jti-v02-1',
      iat: 1_798_000_000,
      exp: 1_798_000_900,
    };

    const legacyParsed = JwtAccessPayloadSchema.parse(baseClaims);
    expect(legacyParsed.mfaRequired).toBe(false);

    const mfaPendingParsed = JwtAccessPayloadSchema.parse({
      ...baseClaims,
      mfaRequired: true,
    });
    expect(mfaPendingParsed.mfaRequired).toBe(true);

    expect(
      JwtAccessPayloadSchema.safeParse({
        ...baseClaims,
        mfaRequired: 'true',
      }).success,
    ).toBe(false);
  });
});
