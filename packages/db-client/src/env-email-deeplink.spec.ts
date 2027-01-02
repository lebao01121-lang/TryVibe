import { describe, expect, it } from 'vitest';
import {
  createSignedEmailOrderViewToken,
  deriveStorefrontOriginFromPublicOrigin,
  detectPrimaryLanIpv4,
  isAllowedCorsOrigin,
  parseCorsOrigins,
  resolveReachableStorefrontBaseUrl,
  verifySignedEmailOrderViewToken,
} from './index';

describe('@atelier/db-client — Email Order HMAC Deep-Link, Storefront Origin Resolution & LAN Dev CORS', () => {
  const secret = 'test-internal-service-secret-32chars!';
  const fixedNowMs = 1_798_500_000_000;

  it('signs and verifies PII-free HMAC-SHA256 email order tokens and blocks IDOR / tampering / expiry', () => {
    const token = createSignedEmailOrderViewToken({
      orderCode: ' tx-20264190f3 ',
      customerEmail: ' LeBao01121@gmail.com ',
      secret,
      ttlSeconds: 3600,
      nowMs: fixedNowMs,
    });

    expect(token).toMatch(/^[0-9a-z]+\.[0-9a-f]{32}$/);
    expect(token.toLowerCase()).not.toContain('lebao');
    expect(token.toLowerCase()).not.toContain('tx-20264190f3');

    // Valid match (case-insensitive orderCode & customerEmail)
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(true);

    // IDOR: different orderCode -> false
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-2026F24CDA',
        customerEmail: 'lebao01121@gmail.com',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(false);

    // Different customerEmail or empty email -> false
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-20264190F3',
        customerEmail: 'other@gmail.com',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(false);
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-20264190F3',
        customerEmail: '',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(false);

    // Expired token -> false
    expect(
      verifySignedEmailOrderViewToken({
        token,
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        secret,
        nowMs: fixedNowMs + 3_600_000,
      }),
    ).toBe(false);

    // 1-char tampered signature -> false
    const flippedLast =
      token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
    expect(
      verifySignedEmailOrderViewToken({
        token: flippedLast,
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(false);

    // Leading-zero malleable base36 prefix -> false
    expect(
      verifySignedEmailOrderViewToken({
        token: `0${token}`,
        orderCode: 'TX-20264190F3',
        customerEmail: 'lebao01121@gmail.com',
        secret,
        nowMs: fixedNowMs + 60_000,
      }),
    ).toBe(false);
  });

  it('derives clean Storefront origins, rewrites -3001/-4000 Dev Tunnels to -3000, and rejects loopback or Admin ports', () => {
    expect(deriveStorefrontOriginFromPublicOrigin(null)).toBeNull();
    expect(deriveStorefrontOriginFromPublicOrigin('http://127.0.0.1:3000')).toBeNull();
    expect(deriveStorefrontOriginFromPublicOrigin('http://localhost:3000/san-pham')).toBeNull();
    expect(deriveStorefrontOriginFromPublicOrigin('http://0.0.0.0:3000')).toBeNull();
    expect(deriveStorefrontOriginFromPublicOrigin('http://[::1]:3000')).toBeNull();

    // Admin / BFF ports on normal hosts are rejected so they never masquerade as Storefront
    expect(deriveStorefrontOriginFromPublicOrigin('http://192.168.1.25:3001')).toBeNull();
    expect(deriveStorefrontOriginFromPublicOrigin('http://192.168.1.25:4000')).toBeNull();

    // VS Code Dev Tunnels on -3001 or -4000 rewrite cleanly to -3000
    expect(
      deriveStorefrontOriginFromPublicOrigin('https://tryvibe99-3001.asse.devtunnels.ms/admin'),
    ).toBe('https://tryvibe99-3000.asse.devtunnels.ms');
    expect(
      deriveStorefrontOriginFromPublicOrigin('https://tryvibe99-4000.asse.devtunnels.ms/bff/v1'),
    ).toBe('https://tryvibe99-3000.asse.devtunnels.ms');
    expect(
      deriveStorefrontOriginFromPublicOrigin('https://tryvibe99-3000.asse.devtunnels.ms/'),
    ).toBe('https://tryvibe99-3000.asse.devtunnels.ms');

    // Valid custom domain & LAN Storefront port :3000
    expect(deriveStorefrontOriginFromPublicOrigin('https://shop.tryvibe.vn/don-hang/123')).toBe(
      'https://shop.tryvibe.vn',
    );
    expect(deriveStorefrontOriginFromPublicOrigin('http://192.168.1.25:3000/')).toBe(
      'http://192.168.1.25:3000',
    );
  });

  it('prioritizes 192.168.* over 10.* and 172.16-31.* in detectPrimaryLanIpv4 and resolves reachable Storefront base URL', () => {
    const chosen = detectPrimaryLanIpv4({
      lo0: [
        {
          address: '127.0.0.1',
          netmask: '255.0.0.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:00',
          internal: true,
          cidr: '127.0.0.1/8',
        },
      ],
      utun3: [
        {
          address: '10.8.0.5',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: '00:00:00:00:00:01',
          internal: false,
          cidr: '10.8.0.5/24',
        },
      ],
      en0: [
        {
          address: '192.168.1.25',
          netmask: '255.255.255.0',
          family: 'IPv4',
          mac: 'aa:bb:cc:dd:ee:ff',
          internal: false,
          cidr: '192.168.1.25/24',
        },
      ],
    });
    expect(chosen).toBe('192.168.1.25');

    // (a) Configured vault public URL wins first
    expect(
      resolveReachableStorefrontBaseUrl({
        configuredPublicUrl: 'https://shop.tryvibe.vn/',
        learnedPublicOrigin: 'https://abc-3000.asse.devtunnels.ms',
        envStorefrontUrl: 'http://127.0.0.1:3000',
      }),
    ).toBe('https://shop.tryvibe.vn');

    // (b) Learned Dev Tunnel origin wins when vault URL is blank, rewriting -3001 -> -3000
    expect(
      resolveReachableStorefrontBaseUrl({
        configuredPublicUrl: '',
        learnedPublicOrigin: 'https://abc-3001.asse.devtunnels.ms',
        envStorefrontUrl: 'http://127.0.0.1:3000',
      }),
    ).toBe('https://abc-3000.asse.devtunnels.ms');

    // (d) Loopback envStorefrontUrl never leaks 127.0.0.1:3000 into mobile emails
    const fallbackUrl = resolveReachableStorefrontBaseUrl({
      configuredPublicUrl: '',
      learnedPublicOrigin: null,
      envStorefrontUrl: 'http://127.0.0.1:3000',
    });
    expect(fallbackUrl).not.toContain('127.0.0.1');
  });

  it('allows RFC1918 LAN & Dev Tunnels CORS origins in non-production, and hard-blocks them in production', () => {
    const allowed = ['https://shop.tryvibe.vn'];

    expect(isAllowedCorsOrigin('http://192.168.1.25:3000', allowed, 'development')).toBe(true);
    expect(isAllowedCorsOrigin('http://10.0.0.14:3001', allowed, 'development')).toBe(true);
    expect(isAllowedCorsOrigin('http://172.20.10.2:3000', allowed, 'development')).toBe(true);
    expect(
      isAllowedCorsOrigin('https://tryvibe-3000.asse.devtunnels.ms', allowed, 'development'),
    ).toBe(true);

    // Invalid IPv4 octet or public internet IP not in allowlist -> false even in development
    expect(isAllowedCorsOrigin('http://192.168.999.1:3000', allowed, 'development')).toBe(false);
    expect(isAllowedCorsOrigin('http://8.8.8.8:3000', allowed, 'development')).toBe(false);

    // Production hard-blocks LAN & Dev Tunnel wildcards
    expect(isAllowedCorsOrigin('http://192.168.1.25:3000', allowed, 'production')).toBe(false);
    expect(
      isAllowedCorsOrigin('https://tryvibe-3000.asse.devtunnels.ms', allowed, 'production'),
    ).toBe(false);
    expect(
      isAllowedCorsOrigin('http://192.168.1.25:3000', allowed, {
        nodeEnv: 'development',
        appEnv: 'production',
      }),
    ).toBe(false);
    expect(isAllowedCorsOrigin('https://shop.tryvibe.vn', allowed, 'production')).toBe(true);

    // V-17: Staging and test also block remote dev origins unless explicitly allowlisted
    expect(isAllowedCorsOrigin('http://192.168.1.25:3000', allowed, 'staging')).toBe(false);
    expect(
      isAllowedCorsOrigin('https://tryvibe-3000.asse.devtunnels.ms', allowed, 'staging'),
    ).toBe(false);
    expect(
      isAllowedCorsOrigin('https://tryvibe-3000.asse.devtunnels.ms', allowed, {
        nodeEnv: 'development',
        appEnv: 'staging',
      }),
    ).toBe(false);
    expect(isAllowedCorsOrigin('http://192.168.1.25:3000', allowed, 'test')).toBe(false);
    expect(
      isAllowedCorsOrigin('https://tryvibe-3000.asse.devtunnels.ms', allowed, 'test'),
    ).toBe(false);
    expect(
      isAllowedCorsOrigin(
        'https://tryvibe-3000.asse.devtunnels.ms',
        [...allowed, 'https://tryvibe-3000.asse.devtunnels.ms'],
        'staging',
      ),
    ).toBe(true);
  });

  it('V-08: enforces configuredPublicUrl > envStorefrontUrl > learnedPublicOrigin(non-prod) and ignores learnedPublicOrigin/LAN in production', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAppEnv = process.env.APP_ENV;
    const prevPublic = process.env.PUBLIC_STOREFRONT_URL;
    const prevStorefront = process.env.STOREFRONT_URL;
    const prevNextPublic = process.env.NEXT_PUBLIC_STOREFRONT_URL;

    try {
      delete process.env.PUBLIC_STOREFRONT_URL;
      delete process.env.STOREFRONT_URL;
      delete process.env.NEXT_PUBLIC_STOREFRONT_URL;

      // Non-prod: explicit non-loopback envStorefrontUrl beats learnedPublicOrigin
      process.env.NODE_ENV = 'development';
      process.env.APP_ENV = 'development';
      expect(
        resolveReachableStorefrontBaseUrl({
          configuredPublicUrl: '',
          envStorefrontUrl: 'https://staging.tryvibe.vn',
          learnedPublicOrigin: 'https://poisoned-3000.asse.devtunnels.ms',
        }),
      ).toBe('https://staging.tryvibe.vn');

      // Production (NODE_ENV=production): ignores learnedPublicOrigin and LAN fallback completely
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = '';
      expect(
        resolveReachableStorefrontBaseUrl({
          configuredPublicUrl: '',
          envStorefrontUrl: 'http://127.0.0.1:3000',
          learnedPublicOrigin: 'https://evil.attacker.tld',
        }),
      ).toBe('http://localhost:3000');

      // Production via APP_ENV=production: also ignores learnedPublicOrigin
      process.env.NODE_ENV = 'development';
      process.env.APP_ENV = 'production';
      expect(
        resolveReachableStorefrontBaseUrl({
          configuredPublicUrl: '',
          envStorefrontUrl: '',
          learnedPublicOrigin: 'https://evil.attacker.tld',
        }),
      ).toBe('http://localhost:3000');

      // Production with configuredPublicUrl / envStorefrontUrl uses trusted config
      expect(
        resolveReachableStorefrontBaseUrl({
          configuredPublicUrl: '',
          envStorefrontUrl: 'https://shop.tryvibe.vn/',
          learnedPublicOrigin: 'https://evil.attacker.tld',
        }),
      ).toBe('https://shop.tryvibe.vn');
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = prevAppEnv;
      if (prevPublic === undefined) delete process.env.PUBLIC_STOREFRONT_URL;
      else process.env.PUBLIC_STOREFRONT_URL = prevPublic;
      if (prevStorefront === undefined) delete process.env.STOREFRONT_URL;
      else process.env.STOREFRONT_URL = prevStorefront;
      if (prevNextPublic === undefined) delete process.env.NEXT_PUBLIC_STOREFRONT_URL;
      else process.env.NEXT_PUBLIC_STOREFRONT_URL = prevNextPublic;
    }
  });

  it('V-17: parseCorsOrigins defaults mergeDefaults to false in production and strips wildcard "*"', () => {
    const prevNodeEnv = process.env.NODE_ENV;
    const prevAppEnv = process.env.APP_ENV;
    try {
      process.env.NODE_ENV = 'production';
      process.env.APP_ENV = '';

      // Strips '*' and does NOT merge localhost defaults in production
      expect(
        parseCorsOrigins('https://shop.tryvibe.vn/, *, https://admin.tryvibe.vn'),
      ).toEqual(['https://shop.tryvibe.vn', 'https://admin.tryvibe.vn']);

      // Wildcard-only or empty raw in production returns empty allowlist (never localhost or '*')
      expect(parseCorsOrigins('*')).toEqual([]);
      expect(parseCorsOrigins('')).toEqual([]);

      // APP_ENV=production also enforces prod mode even if NODE_ENV=development
      process.env.NODE_ENV = 'development';
      process.env.APP_ENV = 'production';
      expect(parseCorsOrigins('*, https://shop.tryvibe.vn')).toEqual([
        'https://shop.tryvibe.vn',
      ]);

      // Development still merges defaults
      process.env.NODE_ENV = 'development';
      process.env.APP_ENV = 'development';
      expect(
        parseCorsOrigins('https://shop.tryvibe.vn', ['http://localhost:3000']),
      ).toEqual(['http://localhost:3000', 'https://shop.tryvibe.vn']);
    } finally {
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
      if (prevAppEnv === undefined) delete process.env.APP_ENV;
      else process.env.APP_ENV = prevAppEnv;
    }
  });
});
