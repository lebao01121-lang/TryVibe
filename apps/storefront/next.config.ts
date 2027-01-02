import os from 'node:os';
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

// Enable Next.js standalone runtime bundle for Docker/Linux/CI builds (and Windows with Developer Mode via NEXT_OUTPUT_STANDALONE=1).
// Prevents Next.js 15 copyTracedFiles EPERM on Windows hosts without SeCreateSymbolicLinkPrivilege for pnpm symlinks.
const useStandaloneOutput =
  process.env.NEXT_OUTPUT_STANDALONE === '1' ||
  process.env.NEXT_OUTPUT_STANDALONE === 'true' ||
  process.env.DOCKER_BUILD === '1' ||
  process.platform !== 'win32';

export default function createNextConfig(phase: string): NextConfig {
  const isDevServer = phase === PHASE_DEVELOPMENT_SERVER;
  const isTurbopack =
    process.env.TURBOPACK === '1' || process.env.TURBOPACK === 'true';

  const distDir =
    process.env.NEXT_BUILD_CHECK === '1'
      ? '.next-check'
      : isDevServer
        ? '.next-dev'
        : '.next';

  const imagesUnoptimized = isDevServer
    ? process.env.NEXT_IMAGE_UNOPTIMIZED !== 'false'
    : process.env.NEXT_IMAGE_UNOPTIMIZED === 'true';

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
    },
    allowedDevOrigins: [
      '127.0.0.1',
      'localhost',
      '127.0.0.1:3000',
      'localhost:3000',
      '*.devtunnels.ms',
      '*.nip.io',
      '*.sslip.io',
      '*.local',
      '*.ts.net',
      'tryvibe.ap.vn',
      '*.tryvibe.ap.vn',
      ...collectLocalLanDevOrigins(3000),
    ],
    images: {
      unoptimized: imagesUnoptimized,
      formats: ['image/avif', 'image/webp'],
      minimumCacheTTL: 300,
      remotePatterns: [
        ...(isDevServer
          ? [
              { protocol: 'http' as const, hostname: 'localhost', port: '3000', pathname: '/**' },
              { protocol: 'http' as const, hostname: '127.0.0.1', port: '3000', pathname: '/**' },
              { protocol: 'http' as const, hostname: 'localhost', port: '4000', pathname: '/**' },
              { protocol: 'http' as const, hostname: '127.0.0.1', port: '4000', pathname: '/**' },
              { protocol: 'http' as const, hostname: 'localhost', port: '9000', pathname: '/**' },
              { protocol: 'http' as const, hostname: '127.0.0.1', port: '9000', pathname: '/**' },
              { protocol: 'http' as const, hostname: 'atelier-minio', port: '9000', pathname: '/**' },
              { protocol: 'http' as const, hostname: 'bff', port: '4000', pathname: '/**' },
            ]
          : []),
        { protocol: 'https', hostname: 'tryvibe.vn', pathname: '/**' },
        { protocol: 'https', hostname: '**.tryvibe.vn', pathname: '/**' },
        { protocol: 'https', hostname: 'tryvibe.ap.vn', pathname: '/**' },
        { protocol: 'https', hostname: '**.tryvibe.ap.vn', pathname: '/**' },
        { protocol: 'https', hostname: 'images.unsplash.com', pathname: '/**' },
        { protocol: 'https', hostname: 'images.pexels.com', pathname: '/**' },
        { protocol: 'https', hostname: 'upload.wikimedia.org', pathname: '/**' },
      ],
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
              value: 'SAMEORIGIN',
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
          source: '/studio-looks/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/products/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/campaigns/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/fonts/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/icons/:path*',
          headers: immutableStaticHeaders,
        },
        {
          source: '/models/:path*',
          headers: immutableStaticHeaders,
        },
      ];
    },
    async rewrites() {
      const bffOrigin = (
        process.env.BFF_INTERNAL_URL ||
        'http://127.0.0.1:4000'
      ).replace(/\/+$/, '');
      // Note: `/storage/[bucket]/[...key]` is served by the App Router Route Handler
      // (`src/app/storage/[bucket]/[...key]/route.ts`) rather than an external `afterFiles`
      // rewrite, because Next.js 15 drops `headers()` on external proxy rewrites and evaluates
      // `afterFiles` before dynamic App Router handlers.
      return [
        {
          source: '/api/v1/:path*',
          destination: `${bffOrigin}/api/v1/:path*`,
        },
        {
          source: '/bff/:path*',
          destination: `${bffOrigin}/bff/:path*`,
        },
        {
          source: '/go/:path*',
          destination: `${bffOrigin}/go/:path*`,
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
    transpilePackages: [
      '@atelier/contracts',
      '@atelier/ui-tokens',
      '@atelier/motion-kit',
    ],
    ...(isTurbopack
      ? {}
      : {
          webpack: (config) => {
            const existing = config.watchOptions?.ignored;
            const ignoredList = Array.isArray(existing)
              ? existing.filter((item: unknown): item is string => typeof item === 'string' && item.length > 0)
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
