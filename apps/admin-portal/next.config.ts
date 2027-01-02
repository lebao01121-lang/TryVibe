import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants';

function collectLocalLanDevOrigins(port: number): string[] {
  const hosts = new Set<string>();
  for (const list of Object.values(os.networkInterfaces())) {
    for (const iface of list ?? []) {
      if (!iface || iface.internal || iface.family !== 'IPv4') continue;
      hosts.add(iface.address);
      hosts.add(`${iface.address}:${port}`);
    }
  }
  return [...hosts];
}

const CONFIG_DIR = path.dirname(fileURLToPath(import.meta.url));
const CONTRACTS_SRC_ENTRY = path.resolve(
  CONFIG_DIR,
  '../../packages/contracts/src/index.ts',
);

// Enable Next.js standalone runtime bundle for Docker/Linux/CI builds (and Windows with Developer Mode via NEXT_OUTPUT_STANDALONE=1).
// Prevents Next.js 15 copyTracedFiles EPERM on Windows hosts without SeCreateSymbolicLinkPrivilege for pnpm symlinks.
const useStandaloneOutput =
  process.env.NEXT_OUTPUT_STANDALONE === '1' ||
  process.env.NEXT_OUTPUT_STANDALONE === 'true' ||
  process.env.DOCKER_BUILD === '1' ||
  process.platform !== 'win32';

export default function createNextConfig(phase: string): NextConfig {
  const isTurbopack =
    process.env.TURBOPACK === '1' || process.env.TURBOPACK === 'true';
  const distDir =
    process.env.NEXT_BUILD_CHECK === '1'
      ? '.next-check'
      : phase === PHASE_DEVELOPMENT_SERVER
        ? '.next-dev'
        : '.next';

  return {
    ...(useStandaloneOutput ? { output: 'standalone' as const } : {}),
    devIndicators: false,
    reactStrictMode: true,
    compress: true,
    poweredByHeader: false,
    distDir,
    turbopack: {},
    experimental: {
      proxyTimeout: 135_000,
      optimizePackageImports: ['@atelier/contracts', '@atelier/motion-kit'],
    },
    allowedDevOrigins: [
      '127.0.0.1',
      'localhost',
      '127.0.0.1:3001',
      'localhost:3001',
      '*.devtunnels.ms',
      '*.nip.io',
      '*.sslip.io',
      '*.local',
      '*.ts.net',
      'tryvibe.ap.vn',
      '*.tryvibe.ap.vn',
      ...collectLocalLanDevOrigins(3001),
    ],
    images: {
      unoptimized: true,
    },
    async rewrites() {
      const bffOrigin = (
        process.env.BFF_INTERNAL_URL || 'http://127.0.0.1:4000'
      ).replace(/\/+$/, '');
      // Note: `/storage/[bucket]/[...key]` is served by the App Router Route Handler
      // (`src/app/storage/[bucket]/[...key]/route.ts`) rather than an external `afterFiles`
      // rewrite, because Next.js 15 drops `headers()` on external proxy rewrites and evaluates
      // `afterFiles` before dynamic App Router handlers.
      return [
        {
          source: '/api/:path*',
          destination: `${bffOrigin}/api/:path*`,
        },
        {
          source: '/bff/:path*',
          destination: `${bffOrigin}/bff/:path*`,
        },
        {
          source: '/socket.io',
          destination: `${bffOrigin}/socket.io/`,
        },
        {
          source: '/socket.io/:path*',
          destination: `${bffOrigin}/socket.io/:path*`,
        },
      ];
    },
    async headers() {
      const immutableStaticHeaders = [
        {
          key: 'Cache-Control',
          value: 'public, max-age=31536000, immutable',
        },
      ];
      return [
        {
          source: '/(.*)',
          headers: [
            {
              key: 'X-Content-Type-Options',
              value: 'nosniff',
            },
            {
              key: 'Referrer-Policy',
              value: 'strict-origin-when-cross-origin',
            },
            {
              key: 'X-Frame-Options',
              value: 'DENY',
            },
            {
              key: 'Content-Security-Policy',
              value:
                "object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
            },
            {
              key: 'Permissions-Policy',
              value: 'camera=(self), microphone=(), geolocation=()',
            },
            {
              key: 'X-DNS-Prefetch-Control',
              value: 'off',
            },
          ],
        },
        {
          source: '/storage/:path*',
          headers: [
            {
              key: 'Content-Security-Policy',
              value: "default-src 'none'; sandbox",
            },
            {
              key: 'X-Content-Type-Options',
              value: 'nosniff',
            },
          ],
        },
        {
          source: '/fonts/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/icons/:path*',
          headers: immutableStaticHeaders,
        },
      ];
    },
    transpilePackages: [
      '@atelier/contracts',
      '@atelier/ui-tokens',
      '@atelier/motion-kit',
    ],
    ...(isTurbopack
      ? {}
      : {
          webpack: (config) => {
            if (fs.existsSync(CONTRACTS_SRC_ENTRY)) {
              config.resolve = config.resolve || {};
              config.resolve.alias = {
                ...(config.resolve.alias || {}),
                '@atelier/contracts$': CONTRACTS_SRC_ENTRY,
              };
              config.module = config.module || {};
              config.module.rules = config.module.rules || [];
              config.module.rules.push({
                test: /[\\/]packages[\\/]contracts[\\/]src[\\/].+\.ts$/,
                sideEffects: false,
              });
            }
            const existing = config.watchOptions?.ignored;
            const ignoredList = Array.isArray(existing)
              ? existing.filter(
                  (item: unknown): item is string =>
                    typeof item === 'string' && item.length > 0,
                )
              : typeof existing === 'string' && existing.length > 0
                ? [existing]
                : ['**/node_modules/**', '**/.git/**', '**/.next/**'];
            config.watchOptions = {
              ...config.watchOptions,
              ignored: Array.from(
                new Set([
                  ...ignoredList,
                  '**/.next/**',
                  '**/.next-dev/**',
                  '**/.next-check/**',
                  '**/.project-data/**',
                ]),
              ),
            };
            return config;
          },
        }),
  };
}
