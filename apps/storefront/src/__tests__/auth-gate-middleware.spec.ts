import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';

function open(path: string, headers: Record<string, string> = {}) {
  return middleware(new NextRequest(`http://127.0.0.1:3000${path}`, { headers }));
}

describe('storefront auth gate', () => {
  it('redirects a guest who opens a protected page', () => {
    const res = open('/tai-khoan', { 'sec-fetch-dest': 'document' });
    assert.equal(res.status, 307);
    assert.match(res.headers.get('location') ?? '', /\/dang-nhap\?callbackUrl=%2Ftai-khoan/);
    // Older browsers and plain HTTP clients send no Sec-Fetch-Dest header.
    assert.equal(open('/tai-khoan').status, 307);
  });

  it('gives the client router no redirect to keep for a protected page', () => {
    const res = open('/tai-khoan', { 'sec-fetch-dest': 'empty' });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get('location'), null);
  });

  it('lets a signed-in shopper and public pages through', () => {
    const cookie = 'atelier_refresh_token=0123456789abcdef';
    assert.equal(open('/tai-khoan', { cookie, 'sec-fetch-dest': 'empty' }).status, 200);
    assert.equal(open('/san-pham', { 'sec-fetch-dest': 'empty' }).status, 200);
  });
});
