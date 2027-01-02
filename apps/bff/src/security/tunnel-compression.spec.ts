import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { ExpressAdapter } from '@nestjs/platform-express';
import type { Request, Response } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createHttpCompressionMiddleware,
  isAllowedDevTunnelOrigin,
  isAllowedNonProdRemotePortalOrigin,
  negotiateAcceptEncoding,
  shouldCompressContentType,
} from '../common/http-compression.middleware';

interface RawHttpResult {
  statusCode: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

function rawHttpRequest(
  port: number,
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
  } = {},
): Promise<RawHttpResult> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer | string) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('HTTP Compression Helpers & VS Code Dev Tunnel Origin Guard', () => {
  it('classifies compressible vs binary/SSE Content-Types accurately', () => {
    expect(shouldCompressContentType('application/json')).toBe(true);
    expect(shouldCompressContentType('application/json; charset=utf-8')).toBe(true);
    expect(shouldCompressContentType('application/problem+json')).toBe(true);
    expect(shouldCompressContentType('text/plain; charset=utf-8')).toBe(true);
    expect(shouldCompressContentType('text/html; charset=utf-8')).toBe(true);
    expect(shouldCompressContentType('application/javascript')).toBe(true);
    expect(shouldCompressContentType('application/xml')).toBe(true);

    // Strictly skipped: SSE & binary/already-compressed media
    expect(shouldCompressContentType('text/event-stream')).toBe(false);
    expect(shouldCompressContentType('text/event-stream; charset=utf-8')).toBe(false);
    expect(shouldCompressContentType('application/pdf')).toBe(false);
    expect(shouldCompressContentType('application/octet-stream')).toBe(false);
    expect(shouldCompressContentType('application/zip')).toBe(false);
    expect(shouldCompressContentType('image/png')).toBe(false);
    expect(shouldCompressContentType('image/jpeg')).toBe(false);
    expect(shouldCompressContentType('image/webp')).toBe(false);
    expect(shouldCompressContentType('video/mp4')).toBe(false);
    expect(shouldCompressContentType('audio/mpeg')).toBe(false);
    expect(shouldCompressContentType('font/woff2')).toBe(false);
    expect(shouldCompressContentType(undefined)).toBe(false);
    expect(shouldCompressContentType('')).toBe(false);
  });

  it('negotiates gzip / deflate Accept-Encoding respecting q-values', () => {
    expect(negotiateAcceptEncoding('gzip, deflate, br')).toBe('gzip');
    expect(negotiateAcceptEncoding('br, deflate')).toBe('deflate');
    expect(negotiateAcceptEncoding('gzip;q=0, deflate;q=1')).toBe('deflate');
    expect(negotiateAcceptEncoding('gzip;q=0.4, deflate;q=0.9')).toBe('deflate');
    expect(negotiateAcceptEncoding('gzip;q=0, deflate;q=0')).toBeNull();
    expect(negotiateAcceptEncoding('br')).toBeNull();
    expect(negotiateAcceptEncoding(undefined)).toBeNull();
  });

  it('strictly validates VS Code Dev Tunnel origins in dev and fails closed in production', () => {
    // Allowed in development & test for :3000 and :3001 over HTTPS
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(true);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3001.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(true);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms/',
        'development',
      ),
    ).toBe(true);
    expect(
      isAllowedDevTunnelOrigin(
        'https://abc123-3001.usw2.devtunnels.ms',
        'test',
      ),
    ).toBe(true);

    // Rejected: plain HTTP
    expect(
      isAllowedDevTunnelOrigin(
        'http://wvb8pqpr-3000.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'http://wvb8pqpr-3001.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(false);

    // Rejected: non-3000/3001 ports
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-4000.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-9000.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3002.asse.devtunnels.ms',
        'development',
      ),
    ).toBe(false);

    // Rejected: evil suffixes, lookalikes, wildcards, empty
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms.evil.com',
        'development',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms:8443',
        'development',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin('https://evil.example.com', 'development'),
    ).toBe(false);
    expect(isAllowedDevTunnelOrigin('*', 'development')).toBe(false);
    expect(isAllowedDevTunnelOrigin(undefined, 'development')).toBe(false);

    // Rejected: ALL devtunnels origins when nodeEnv === 'production'
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms',
        'production',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3001.asse.devtunnels.ms',
        'production',
      ),
    ).toBe(false);
    expect(
      isAllowedDevTunnelOrigin(
        'https://wvb8pqpr-3000.asse.devtunnels.ms',
        'PRODUCTION',
      ),
    ).toBe(false);

    // Non-prod private LAN, Tailscale CGNAT, private-IP nip.io/sslip.io, MagicDNS & mDNS origins on :3000/:3001
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.19:3000', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.19:3001', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://100.88.12.34:3001', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.50.nip.io:3000', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://192-168-1-50.sslip.io:3001', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://10.0.0.8.nip.io:3001', 'test'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://172-16-10-4.sslip.io:3000', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://100.88.12.34.nip.io:3000', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://winbox.tail1a2b.ts.net', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://winbox.tail1a2b.ts.net:3000', 'development'),
    ).toBe(true);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://atelier-mac.local:3001', 'development'),
    ).toBe(true);

    // Rejected lookalikes, public-IP nip.io, non-portal ports, userinfo, paths & production fail-closed
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.19:4000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://8.8.8.8.nip.io:3000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://evil.nip.io:3000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168-1.50.nip.io:3000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.50.nip.io:4000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://winbox.tail1a2b.ts.net:4000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://user@wvb8pqpr-3000.asse.devtunnels.ms', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://wvb8pqpr-3000.asse.devtunnels.ms/path', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://evil.example.com:3000', 'development'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.19:3001', 'production'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('http://192.168.1.50.nip.io:3000', 'production'),
    ).toBe(false);
    expect(
      isAllowedNonProdRemotePortalOrigin('https://winbox.tail1a2b.ts.net', 'prod'),
    ).toBe(false);
  });
});

describe('createHttpCompressionMiddleware (Express HTTP end-to-end)', () => {
  let server: http.Server;
  let port: number;

  const largeCatalogPayload = {
    success: true,
    data: {
      items: Array.from({ length: 40 }, (_, i) => ({
        id: `spu-atelier-${String(i + 1).padStart(3, '0')}`,
        slug: `ao-dai-lua-to-tam-di-san-${i + 1}`,
        name: `Áo Sơ Mi Nam Oxford TryVibe Phiên bản ${i + 1}`,
        collection: 'Xuan Tam Xuan 2026',
        salePriceVnd: 2_890_000 + i * 50_000,
        tags: ['quiet-luxury', 'silk', 'vietnam-heritage', 'atelier'],
      })),
    },
  };
  const largeCatalogJson = JSON.stringify(largeCatalogPayload);
  const largePdfBytes = Buffer.from(`%PDF-1.4\n${'A'.repeat(4096)}\n%%EOF`, 'utf8');
  const largePngBytes = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(4096, 0x42),
  ]);

  beforeAll(async () => {
    const expressApp = new ExpressAdapter().getInstance();
    expressApp.use(createHttpCompressionMiddleware());

    expressApp.get('/large-json', (_req: Request, res: Response) => {
      res.setHeader('Vary', 'Origin');
      res.status(200).json(largeCatalogPayload);
    });

    expressApp.get('/large-end-buffer', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Length', String(Buffer.byteLength(largeCatalogJson)));
      res.end(Buffer.from(largeCatalogJson, 'utf8'));
    });

    expressApp.get('/small-json', (_req: Request, res: Response) => {
      res.status(200).json({ ok: true, count: 3 });
    });

    expressApp.get('/sse-stream', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.flushHeaders();
      res.write(`data: ${'hello-atelier-sse-'.repeat(120)}\n\n`);
      res.end();
    });

    expressApp.get('/sse-single-end', (_req: Request, res: Response) => {
      res.setHeader('Content-Type', 'text/event-stream');
      res.end(`data: ${'single-shot-sse-'.repeat(150)}\n\n`);
    });

    expressApp.get('/binary-pdf', (_req: Request, res: Response) => {
      res.status(200).type('application/pdf').send(largePdfBytes);
    });

    expressApp.get('/binary-png', (_req: Request, res: Response) => {
      res.status(200).type('image/png').send(largePngBytes);
    });

    expressApp.get('/no-content', (_req: Request, res: Response) => {
      res.status(204).end();
    });

    expressApp.get('/not-modified', (_req: Request, res: Response) => {
      res.status(304).end();
    });

    expressApp.get('/pre-encoded', (_req: Request, res: Response) => {
      const preGzipped = zlib.gzipSync(Buffer.from(largeCatalogJson, 'utf8'));
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Encoding', 'gzip');
      res.end(preGzipped);
    });

    expressApp.get('/socket.io/', (_req: Request, res: Response) => {
      res.status(200).type('text/plain').send('0{"sid":"abc"}'.repeat(200));
    });

    server = http.createServer(expressApp);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        port = (server.address() as AddressInfo).port;
        resolve();
      });
    });
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });

  it('compresses JSON payloads >= 1KB with gzip (>50% size reduction), updates Content-Length, and preserves Vary: Origin, Accept-Encoding', async () => {
    const uncompressedBytes = Buffer.byteLength(largeCatalogJson, 'utf8');
    expect(uncompressedBytes).toBeGreaterThan(4096);

    const res = await rawHttpRequest(port, '/large-json', {
      headers: { 'Accept-Encoding': 'gzip, deflate, br' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(String(res.headers.vary)).toContain('Origin');
    expect(String(res.headers.vary)).toContain('Accept-Encoding');
    expect(Number(res.headers['content-length'])).toBe(res.body.byteLength);
    expect(res.body.byteLength).toBeLessThan(uncompressedBytes * 0.5);

    const decompressed = zlib.gunzipSync(res.body).toString('utf8');
    expect(JSON.parse(decompressed)).toEqual(largeCatalogPayload);
  });

  it('supports deflate fallback and compresses raw res.end(Buffer) JSON responses cleanly', async () => {
    const uncompressedBytes = Buffer.byteLength(largeCatalogJson, 'utf8');

    const deflateRes = await rawHttpRequest(port, '/large-json', {
      headers: { 'Accept-Encoding': 'deflate' },
    });
    expect(deflateRes.statusCode).toBe(200);
    expect(deflateRes.headers['content-encoding']).toBe('deflate');
    expect(String(deflateRes.headers.vary)).toContain('Accept-Encoding');
    expect(deflateRes.body.byteLength).toBeLessThan(uncompressedBytes * 0.5);
    expect(JSON.parse(zlib.inflateSync(deflateRes.body).toString('utf8'))).toEqual(
      largeCatalogPayload,
    );

    const endBufRes = await rawHttpRequest(port, '/large-end-buffer', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(endBufRes.statusCode).toBe(200);
    expect(endBufRes.headers['content-encoding']).toBe('gzip');
    expect(Number(endBufRes.headers['content-length'])).toBe(endBufRes.body.byteLength);
    expect(endBufRes.body.byteLength).toBeLessThan(uncompressedBytes * 0.5);
    expect(JSON.parse(zlib.gunzipSync(endBufRes.body).toString('utf8'))).toEqual(
      largeCatalogPayload,
    );
  });

  it('skips small (<1KB) JSON payloads and requests without Accept-Encoding while preserving Vary: Accept-Encoding', async () => {
    const smallRes = await rawHttpRequest(port, '/small-json', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(smallRes.statusCode).toBe(200);
    expect(smallRes.headers['content-encoding']).toBeUndefined();
    expect(String(smallRes.headers.vary)).toContain('Accept-Encoding');
    expect(JSON.parse(smallRes.body.toString('utf8'))).toEqual({ ok: true, count: 3 });

    const noAeRes = await rawHttpRequest(port, '/large-json');
    expect(noAeRes.statusCode).toBe(200);
    expect(noAeRes.headers['content-encoding']).toBeUndefined();
    expect(String(noAeRes.headers.vary)).toContain('Accept-Encoding');
    expect(JSON.parse(noAeRes.body.toString('utf8'))).toEqual(largeCatalogPayload);
  });

  it('strictly skips SSE (text/event-stream), application/pdf, image/png, HEAD, 204, 304, x-no-compression, pre-encoded, and /socket.io', async () => {
    const sseStreamRes = await rawHttpRequest(port, '/sse-stream', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(sseStreamRes.statusCode).toBe(200);
    expect(sseStreamRes.headers['content-encoding']).toBeUndefined();
    expect(sseStreamRes.body.toString('utf8')).toContain('hello-atelier-sse-');

    const sseSingleRes = await rawHttpRequest(port, '/sse-single-end', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(sseSingleRes.statusCode).toBe(200);
    expect(sseSingleRes.headers['content-encoding']).toBeUndefined();
    expect(sseSingleRes.body.toString('utf8')).toContain('single-shot-sse-');

    const pdfRes = await rawHttpRequest(port, '/binary-pdf', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers['content-encoding']).toBeUndefined();
    expect(pdfRes.body.equals(largePdfBytes)).toBe(true);

    const pngRes = await rawHttpRequest(port, '/binary-png', {
      headers: { 'Accept-Encoding': 'gzip, deflate' },
    });
    expect(pngRes.statusCode).toBe(200);
    expect(pngRes.headers['content-encoding']).toBeUndefined();
    expect(pngRes.body.equals(largePngBytes)).toBe(true);

    const headRes = await rawHttpRequest(port, '/large-json', {
      method: 'HEAD',
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(headRes.statusCode).toBe(200);
    expect(headRes.headers['content-encoding']).toBeUndefined();
    expect(headRes.body.byteLength).toBe(0);

    const res204 = await rawHttpRequest(port, '/no-content', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(res204.statusCode).toBe(204);
    expect(res204.headers['content-encoding']).toBeUndefined();

    const res304 = await rawHttpRequest(port, '/not-modified', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(res304.statusCode).toBe(304);
    expect(res304.headers['content-encoding']).toBeUndefined();

    const noCompRes = await rawHttpRequest(port, '/large-json', {
      headers: { 'Accept-Encoding': 'gzip', 'x-no-compression': '1' },
    });
    expect(noCompRes.statusCode).toBe(200);
    expect(noCompRes.headers['content-encoding']).toBeUndefined();
    expect(JSON.parse(noCompRes.body.toString('utf8'))).toEqual(largeCatalogPayload);

    const preEncodedRes = await rawHttpRequest(port, '/pre-encoded', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(preEncodedRes.statusCode).toBe(200);
    expect(preEncodedRes.headers['content-encoding']).toBe('gzip');
    // Must NOT be double-gzipped — a single gunzip recovers the exact JSON
    expect(JSON.parse(zlib.gunzipSync(preEncodedRes.body).toString('utf8'))).toEqual(
      largeCatalogPayload,
    );

    const socketIoRes = await rawHttpRequest(port, '/socket.io/?EIO=4&transport=polling', {
      headers: { 'Accept-Encoding': 'gzip' },
    });
    expect(socketIoRes.statusCode).toBe(200);
    expect(socketIoRes.headers['content-encoding']).toBeUndefined();
  });

  it('compresses large responses asynchronously without blocking res.end() synchronously', async () => {
    const middleware = createHttpCompressionMiddleware();
    const headers = new Map<string, string | number | readonly string[]>([
      ['content-type', 'application/json; charset=utf-8'],
    ]);
    let ended = false;
    let compressedBody: Buffer | undefined;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>((r) => {
      resolveDone = r;
    });

    const mockReq = {
      method: 'GET',
      url: '/async-check',
      originalUrl: '/async-check',
      headers: { 'accept-encoding': 'gzip' },
    } as unknown as Request;
    const mockRes = {
      statusCode: 200,
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      getHeader: (k: string) => headers.get(k.toLowerCase()),
      setHeader: (k: string, v: string | number | readonly string[]) => {
        headers.set(k.toLowerCase(), v);
      },
      removeHeader: (k: string) => {
        headers.delete(k.toLowerCase());
      },
      write: () => true,
      end: (chunk?: unknown) => {
        ended = true;
        compressedBody = Buffer.isBuffer(chunk) ? chunk : undefined;
        resolveDone();
        return mockRes;
      },
    } as unknown as Response;

    middleware(mockReq, mockRes, () => {
      mockRes.end(largeCatalogJson, 'utf8');
    });

    // Proof of non-blocking async zlib: original end() must NOT have fired synchronously
    expect(ended).toBe(false);
    await donePromise;
    expect(ended).toBe(true);
    expect(headers.get('content-encoding')).toBe('gzip');
    expect(compressedBody).toBeDefined();
    expect(JSON.parse(zlib.gunzipSync(compressedBody!).toString('utf8'))).toEqual(
      largeCatalogPayload,
    );
  });
});
