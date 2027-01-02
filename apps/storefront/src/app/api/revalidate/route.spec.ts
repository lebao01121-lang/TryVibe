import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { after, before, beforeEach, describe, it } from 'node:test';
import { NextRequest } from 'next/server';

const nodeRequire = createRequire(__filename);
const nextCache = nodeRequire('next/cache') as {
  revalidatePath: (path: string, type?: 'layout' | 'page') => void;
  revalidateTag: (tag: string) => void;
};

const originalRevalidatePath = nextCache.revalidatePath;
const originalRevalidateTag = nextCache.revalidateTag;

const pathCalls: Array<{ path: string; type?: 'layout' | 'page' }> = [];
const tagCalls: string[] = [];

nextCache.revalidatePath = (path: string, type?: 'layout' | 'page') => {
  pathCalls.push({ path, type });
};
nextCache.revalidateTag = (tag: string) => {
  tagCalls.push(tag);
};

let POST: (request: NextRequest) => Promise<Response>;

const savedEnv = {
  NODE_ENV: process.env.NODE_ENV,
  APP_ENV: process.env.APP_ENV,
  REVALIDATE_SECRET: process.env.REVALIDATE_SECRET,
  INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
};

function restoreEnv(): void {
  const envRecord = process.env as Record<string, string | undefined>;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) {
      delete envRecord[key];
    } else {
      envRecord[key] = value;
    }
  }
}

function buildRevalidateRequest(
  body: unknown,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest('http://127.0.0.1:3000/api/revalidate', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

describe('POST /api/revalidate — On-Demand ISR Security & Path Validation', () => {
  before(async () => {
    const routeMod = await import('./route');
    POST = routeMod.POST;
  });

  beforeEach(() => {
    pathCalls.length = 0;
    tagCalls.length = 0;
    restoreEnv();
    const envRecord = process.env as Record<string, string | undefined>;
    envRecord.NODE_ENV = 'test';
    delete envRecord.APP_ENV;
    envRecord.REVALIDATE_SECRET = 'test-revalidate-secret-strong-2026';
    envRecord.INTERNAL_SERVICE_SECRET = 'test-internal-secret-strong-2026';
  });

  after(() => {
    restoreEnv();
    nextCache.revalidatePath = originalRevalidatePath;
    nextCache.revalidateTag = originalRevalidateTag;
  });

  it('returns 401 when secret header is missing or invalid', async () => {
    const missingRes = await POST(
      buildRevalidateRequest({ slug: 'ao-linen-trang' }),
    );
    assert.equal(missingRes.status, 401);
    const missingJson = (await missingRes.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(missingJson.ok, false);
    assert.equal(missingJson.error, 'UNAUTHORIZED_REVALIDATE_SECRET');
    assert.equal(pathCalls.length, 0);
    assert.equal(tagCalls.length, 0);

    const wrongRes = await POST(
      buildRevalidateRequest(
        { slug: 'ao-linen-trang' },
        { 'x-revalidate-secret': 'wrong-secret-value' },
      ),
    );
    assert.equal(wrongRes.status, 401);
    const wrongJson = (await wrongRes.json()) as {
      ok: boolean;
      error: string;
    };
    assert.equal(wrongJson.ok, false);
    assert.equal(wrongJson.error, 'UNAUTHORIZED_REVALIDATE_SECRET');
    assert.equal(pathCalls.length, 0);
    assert.equal(tagCalls.length, 0);
  });

  it('returns 200 and revalidates /, /bo-suu-tap, /san-pham/{slug} + catalog tags when given valid secret and slug', async () => {
    const res = await POST(
      buildRevalidateRequest(
        { slug: 'ao-linen-trang' },
        { 'x-revalidate-secret': 'test-revalidate-secret-strong-2026' },
      ),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      revalidated: boolean;
      revalidatedPaths: string[];
      revalidatedTags: string[];
      revalidatedAt: string;
    };

    assert.equal(json.ok, true);
    assert.equal(json.revalidated, true);
    assert.ok(Date.parse(json.revalidatedAt) > 0);
    assert.deepEqual(json.revalidatedPaths, [
      '/',
      '/bo-suu-tap',
      '/san-pham/ao-linen-trang',
    ]);
    assert.ok(json.revalidatedTags.includes('catalog'));
    assert.ok(json.revalidatedTags.includes('collections'));
    assert.ok(json.revalidatedTags.includes('product:ao-linen-trang'));

    const calledPaths = pathCalls.map((call) => call.path);
    assert.ok(calledPaths.includes('/'));
    assert.ok(calledPaths.includes('/bo-suu-tap'));
    assert.ok(calledPaths.includes('/san-pham/ao-linen-trang'));
    assert.ok(tagCalls.includes('catalog'));
    assert.ok(tagCalls.includes('product:ao-linen-trang'));
  });

  it('accepts x-internal-secret matched against INTERNAL_SERVICE_SECRET and supports empty default payload', async () => {
    const res = await POST(
      buildRevalidateRequest(
        {},
        { 'x-internal-secret': 'test-internal-secret-strong-2026' },
      ),
    );
    assert.equal(res.status, 200);
    const json = (await res.json()) as {
      ok: boolean;
      revalidatedPaths: string[];
      revalidatedTags: string[];
    };
    assert.equal(json.ok, true);
    assert.deepEqual(json.revalidatedPaths, ['/', '/bo-suu-tap']);
    assert.ok(json.revalidatedTags.includes('catalog'));
    assert.ok(json.revalidatedTags.includes('collections'));
    assert.ok(pathCalls.some((c) => c.path === '/'));
    assert.ok(pathCalls.some((c) => c.path === '/bo-suu-tap'));
  });

  it('rejects external URLs, protocol-relative paths, traversal (.. / %2e%2e), and unsafe slugs with 400', async () => {
    const unsafePayloads: Array<Record<string, unknown>> = [
      { paths: ['https://evil.com/phish'] },
      { paths: ['http://169.254.169.254/latest/meta-data'] },
      { paths: ['//evil.com/bo-suu-tap'] },
      { paths: ['/san-pham/../../etc/passwd'] },
      { paths: ['/bo-suu-tap/%2e%2e/secret'] },
      { paths: ['/san-pham\\..\\secret'] },
      { paths: ['/bo-suu-tap?inject=1'] },
      { slug: '../etc/passwd' },
      { slug: 'https://evil.com/slug' },
      { slug: 'ao-linen/../../admin' },
    ];

    for (const payload of unsafePayloads) {
      pathCalls.length = 0;
      tagCalls.length = 0;
      const res = await POST(
        buildRevalidateRequest(payload, {
          'x-revalidate-secret': 'test-revalidate-secret-strong-2026',
        }),
      );
      assert.equal(
        res.status,
        400,
        `Expected 400 for unsafe payload ${JSON.stringify(payload)}`,
      );
      const json = (await res.json()) as {
        ok: boolean;
        error: string;
        rejectedPaths: string[];
      };
      assert.equal(json.ok, false);
      assert.equal(json.error, 'INVALID_REVALIDATE_PATH');
      assert.ok(json.rejectedPaths.length > 0);
      assert.equal(pathCalls.length, 0);
      assert.equal(tagCalls.length, 0);
    }
  });

  it('fails closed with 503 in production when no non-default revalidate secret is configured', async () => {
    const envRecord = process.env as Record<string, string | undefined>;
    envRecord.NODE_ENV = 'production';
    delete envRecord.REVALIDATE_SECRET;
    delete envRecord.INTERNAL_SERVICE_SECRET;

    const res = await POST(
      buildRevalidateRequest(
        { slug: 'ao-linen-trang' },
        { 'x-revalidate-secret': 'Atelier_Isr_Revalidate_2026!' },
      ),
    );
    assert.equal(res.status, 503);
    const json = (await res.json()) as { ok: boolean; error: string };
    assert.equal(json.ok, false);
    assert.equal(json.error, 'REVALIDATE_SECRET_NOT_CONFIGURED');
    assert.equal(pathCalls.length, 0);
    assert.equal(tagCalls.length, 0);
  });
});
