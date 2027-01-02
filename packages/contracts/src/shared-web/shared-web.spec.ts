import { describe, expect, it } from 'vitest';
import {
  AbuseRestrictionLevel,
  AdminPaymentWebhooksQuerySchema,
  AdminReviewsQuerySchema,
  ChatCompensationActionType,
  CustomerLegitimacyVerdict,
  CustomerOrderProfileIdentityState,
  CustomerOrderProfileRecommendedAction,
  ErpReceiptCrossCheckMatchStatus,
  OptionalQueryBooleanSchema,
  OrderReturnEligibilityReason,
  ReceiptDocumentClass,
  ReceiptForensicsVerdict,
  ReceiptVerificationOutcome,
  STORAGE_PROXY_SANDBOX_CSP,
  SizeExchangeFitDirection,
  SizeExchangeResolutionStatus,
  asFiniteNumber,
  asRecord,
  asStr,
  boundedMapSet,
  clamp,
  copyTextWithFallback,
  createStorageProxyHandlers,
  encodeIsoQrMatrix,
  escapeXml,
  extractTrustedClientIp,
  foldVietnamese,
  foldVietnameseAscii,
  formatDateTimeVi,
  formatVnd,
  hasControlChars,
  isIpInCidr,
  isPrivateOrReservedIpAddress,
  isSafeHref,
  isValidUuid,
  lerp,
  normalizeAbuseStrikeSnapshot,
  normalizeCompensationResult,
  normalizeCustomerOrderProfile,
  normalizeCustomerOrderSnapshotItem,
  normalizeErpReceiptCrossCheck,
  normalizeExtractedPurchaseReferences,
  normalizeHandoverSummaryCard,
  normalizeIpAddress,
  normalizeReceiptSemanticExtraction,
  normalizeReceiptVerificationSummary,
  normalizeRecommendedResolution,
  normalizeSizeExchangeSessionContext,
  normalizeVerifiedOrderProofContext,
  parseMarkdownBlocks,
  parseOptionalBoolean,
  parseOptionalInt,
  parseTrustProxyCidrs,
  readSingleHeader,
  slugifyVi,
  toIso,
  toIsoNullable,
  tokenizeInlineMarkdown,
} from '../index';

describe('shared-web/common-utils', () => {
  it('handles record/string/number coercion and numeric helpers safely', () => {
    expect(asRecord({ a: 1 })).toEqual({ a: 1 });
    expect(asRecord(null)).toBeNull();
    expect(asRecord([1, 2])).toBeNull();
    expect(asRecord('str')).toBeNull();

    expect(asStr('  TryVibe  ')).toBe('TryVibe');
    expect(asStr('   ', 'fallback')).toBe('fallback');
    expect(asStr(42, 'fallback')).toBe('fallback');

    expect(asFiniteNumber(42.5)).toBe(42.5);
    expect(asFiniteNumber(' 19.5 ')).toBe(19.5);
    expect(asFiniteNumber(Number.NaN)).toBeNull();
    expect(asFiniteNumber(Number.POSITIVE_INFINITY)).toBeNull();
    expect(asFiniteNumber('')).toBeNull();

    expect(clamp(15, 0, 10)).toBe(10);
    expect(clamp(-5, 0, 10)).toBe(0);
    expect(clamp(Number.NaN, 2, 10)).toBe(2);
    expect(lerp(10, 20, 0.25)).toBe(12.5);
  });

  it('parses ISO dates, optional booleans/ints, UUIDs, headers, XML, VND, and Vietnamese slugs', () => {
    const fixed = '2026-12-24T08:30:00.000Z';
    expect(toIso(new Date(fixed))).toBe(fixed);
    expect(toIso(fixed)).toBe(fixed);
    expect(toIsoNullable(null)).toBeNull();
    expect(toIsoNullable('   ')).toBeNull();
    expect(toIsoNullable('not-a-date')).toBeNull();
    expect(toIsoNullable(fixed)).toBe(fixed);

    expect(parseOptionalBoolean('true')).toBe(true);
    expect(parseOptionalBoolean('1')).toBe(true);
    expect(parseOptionalBoolean('no')).toBe(false);
    expect(parseOptionalBoolean('invalid')).toBeUndefined();
    expect(parseOptionalBoolean('invalid', true)).toBe(true);

    expect(parseOptionalInt('42')).toBe(42);
    expect(parseOptionalInt('-7')).toBe(-7);
    expect(parseOptionalInt('12.5')).toBeUndefined();
    expect(parseOptionalInt('12px')).toBeUndefined();

    expect(hasControlChars('clean-text')).toBe(false);
    expect(hasControlChars('a\x00b')).toBe(true);
    expect(hasControlChars('a\r\nb')).toBe(true);
    expect(hasControlChars('a\x7fb')).toBe(true);

    expect(slugifyVi('Áo Khoác Gió Nam — Đen Tuyền!')).toBe('ao-khoac-gio-nam-den-tuyen');
    expect(formatVnd(2_850_000)).toMatch(/2[.,]850[.,]000₫/);
    expect(formatVnd(-0.2)).toBe('0₫');
    expect(formatVnd(null, '—')).toBe('—');

    expect(formatDateTimeVi(null)).toBe('—');
    expect(formatDateTimeVi(null, 'Không giới hạn')).toBe('Không giới hạn');
    expect(formatDateTimeVi('invalid-raw-timestamp-extra')).toBe('invalid-raw-time');
    expect(formatDateTimeVi(fixed)).toMatch(/\d{2}\/\d{2}\/2026/);

    expect(escapeXml(`<tag attr="a&b">'x'</tag>`)).toBe(
      '&lt;tag attr=&quot;a&amp;b&quot;&gt;&apos;x&apos;&lt;/tag&gt;',
    );

    expect(isValidUuid('0193c9d0-1234-7000-8000-123456789abc')).toBe(true);
    expect(isValidUuid('not-a-uuid')).toBe(false);

    expect(
      readSingleHeader({ 'X-Correlation-Id': [' corr-1 ', 'corr-2'] }, 'x-correlation-id'),
    ).toBe('corr-1');
    expect(
      readSingleHeader(new Headers({ 'X-Correlation-Id': '  corr-web  ' }), 'x-correlation-id'),
    ).toBe('corr-web');
    expect(readSingleHeader({ empty: '   ' }, 'empty')).toBeNull();
  });

  it('parses query boolean strings safely without z.coerce.boolean() or truthy "false" traps', () => {
    expect(OptionalQueryBooleanSchema.parse(undefined)).toBeUndefined();
    expect(OptionalQueryBooleanSchema.parse('')).toBeUndefined();
    expect(OptionalQueryBooleanSchema.parse('   ')).toBeUndefined();
    expect(OptionalQueryBooleanSchema.parse(true)).toBe(true);
    expect(OptionalQueryBooleanSchema.parse(false)).toBe(false);
    expect(OptionalQueryBooleanSchema.parse('true')).toBe(true);
    expect(OptionalQueryBooleanSchema.parse('TRUE')).toBe(true);
    expect(OptionalQueryBooleanSchema.parse('1')).toBe(true);
    expect(OptionalQueryBooleanSchema.parse(1)).toBe(true);
    expect(OptionalQueryBooleanSchema.parse('false')).toBe(false);
    expect(OptionalQueryBooleanSchema.parse('FALSE')).toBe(false);
    expect(OptionalQueryBooleanSchema.parse('0')).toBe(false);
    expect(OptionalQueryBooleanSchema.parse(0)).toBe(false);
    expect(OptionalQueryBooleanSchema.safeParse('not-a-bool').success).toBe(false);

    expect(AdminReviewsQuerySchema.parse({ isHidden: 'false' }).isHidden).toBe(false);
    expect(AdminReviewsQuerySchema.parse({ isHidden: '0' }).isHidden).toBe(false);
    expect(AdminReviewsQuerySchema.parse({ isHidden: 'true' }).isHidden).toBe(true);
    expect(AdminReviewsQuerySchema.parse({ isHidden: '' }).isHidden).toBeUndefined();

    expect(
      AdminPaymentWebhooksQuerySchema.parse({ signatureValid: 'false' }).signatureValid,
    ).toBe(false);
    expect(AdminPaymentWebhooksQuerySchema.parse({ signatureValid: '0' }).signatureValid).toBe(
      false,
    );
    expect(
      AdminPaymentWebhooksQuerySchema.parse({ signatureValid: 'true' }).signatureValid,
    ).toBe(true);
    expect(
      AdminPaymentWebhooksQuerySchema.parse({ signatureValid: '' }).signatureValid,
    ).toBeUndefined();
    expect(
      AdminPaymentWebhooksQuerySchema.safeParse({ signatureValid: 'ALL' }).success,
    ).toBe(false);
  });
});

describe('shared-web/storage-proxy', () => {
  it('enforces bucket allowlist, traversal blocks, redirect rejection, HTML/SVG 403, header passthrough, and sandbox CSP', async () => {
    const calls: Array<{ url: string; method: string; headers: Headers; redirect?: RequestRedirect }> = [];

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        headers: new Headers(init?.headers),
        redirect: init?.redirect,
      });

      if (url.includes('evil.html')) {
        return new Response('<html><script>alert(1)</script></html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      if (url.includes('evil.svg')) {
        return new Response('<svg onload="alert(1)"/>', {
          status: 200,
          headers: { 'Content-Type': 'image/svg+xml' },
        });
      }
      if (url.includes('redir.webp')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response(new Uint8Array([0x52, 0x49, 0x46, 0x46]), {
        status: 200,
        headers: {
          'Content-Type': 'image/webp',
          'Content-Length': '4',
          ETag: '"etag-v1"',
          'Accept-Ranges': 'bytes',
        },
      });
    };

    const { GET, HEAD } = createStorageProxyHandlers({
      minioOrigin: 'http://127.0.0.1:9000',
      fetchFn: mockFetch,
    });

    // 1. Valid public asset forwards Range/ETag and sets sandbox CSP + nosniff + public cache
    const okRes = await GET(
      new Request('http://127.0.0.1:3000/storage/atelier-garments/seed/coat.webp', {
        headers: { Range: 'bytes=0-3', 'If-None-Match': '"old"' },
      }),
      { params: Promise.resolve({ bucket: 'atelier-garments', key: ['seed', 'coat.webp'] }) },
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('content-security-policy')).toBe(STORAGE_PROXY_SANDBOX_CSP);
    expect(okRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(okRes.headers.get('cache-control')).toMatch(/^public,/);
    expect(okRes.headers.get('etag')).toBe('"etag-v1"');
    expect(calls[0]?.redirect).toBe('manual');
    expect(calls[0]?.headers.get('range')).toBe('bytes=0-3');

    // 2. V-22: HEAD strips arbitrary client query strings before forwarding to MinIO and returns no body
    const headRes = await HEAD(
      new Request(
        'http://127.0.0.1:3000/storage/atelier-garments/garments/coat.webp?v=2&acl&response-content-type=text/html',
        { method: 'HEAD' },
      ),
      { params: Promise.resolve({ bucket: 'atelier-garments', key: ['garments', 'coat.webp'] }) },
    );
    expect(headRes.status).toBe(200);
    expect(headRes.body).toBeNull();
    expect(calls[1]?.url).toBe('http://127.0.0.1:9000/atelier-garments/garments/coat.webp');

    // 2b. V-22: GET also strips arbitrary S3 query params (?versions, ?list-type=2, ?response-content-disposition)
    const strippedGetRes = await GET(
      new Request(
        'http://127.0.0.1:3000/storage/atelier-public/variants/item.webp?versions=&list-type=2',
      ),
      { params: Promise.resolve({ bucket: 'atelier-public', key: ['variants', 'item.webp'] }) },
    );
    expect(strippedGetRes.status).toBe(200);
    expect(calls[2]?.url).toBe('http://127.0.0.1:9000/atelier-public/variants/item.webp');

    // 2c. V-22: Unfinalized raw/ staging keys are hard-blocked (403) with zero upstream fetch
    const beforeRawReject = calls.length;
    for (const [bucket, key, rawPath] of [
      ['atelier-public', ['raw', 'lookbook', 'evil.html'], '/storage/atelier-public/raw/lookbook/evil.html'],
      ['atelier-garments', ['raw', 'tryon-flat', 'draft.png'], '/storage/atelier-garments/raw/tryon-flat/draft.png'],
      ['atelier-assets', ['RAW', 'hero', 'draft.mp4'], '/storage/atelier-assets/RAW/hero/draft.mp4'],
      ['atelier-public', ['%72aw', 'encoded.png'], '/storage/atelier-public/%72aw/encoded.png'],
    ] as const) {
      const rawRes = await GET(new Request(`http://127.0.0.1:3000${rawPath}`), {
        params: Promise.resolve({ bucket, key: [...key] }),
      });
      expect(rawRes.status).toBe(403);
      expect(rawRes.headers.get('content-security-policy')).toBe(STORAGE_PROXY_SANDBOX_CSP);
      expect(rawRes.headers.get('x-content-type-options')).toBe('nosniff');
    }
    expect(calls.length).toBe(beforeRawReject);

    // 3. Disallowed buckets & traversal / backslash / null-byte paths return 404 with zero upstream fetch
    const beforeReject = calls.length;
    for (const [bucket, key, rawPath] of [
      ['atelier-documents', ['secret.pdf'], '/storage/atelier-documents/secret.pdf'],
      ['atelier-private-tryon', ['job-1.webp'], '/storage/atelier-private-tryon/job-1.webp'],
      ['atelier-public', ['..', 'secret.png'], '/storage/atelier-public/%2e%2e/secret.png'],
      ['atelier-public', ['a\\b.png'], '/storage/atelier-public/a%5cb.png'],
      ['atelier-public', ['bad%00.png'], '/storage/atelier-public/bad%00.png'],
    ] as const) {
      const res = await GET(new Request(`http://127.0.0.1:3000${rawPath}`), {
        params: Promise.resolve({ bucket, key: [...key] }),
      });
      expect(res.status).toBe(404);
      expect(res.headers.get('content-security-policy')).toBe(STORAGE_PROXY_SANDBOX_CSP);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
    expect(calls.length).toBe(beforeReject);

    // 4. HTML and SVG payloads hard-blocked with 403 + sandbox CSP
    for (const file of ['evil.html', 'evil.svg']) {
      const res = await GET(
        new Request(`http://127.0.0.1:3000/storage/atelier-public/${file}`),
        { params: Promise.resolve({ bucket: 'atelier-public', key: [file] }) },
      );
      expect(res.status).toBe(403);
      expect(res.headers.get('content-security-policy')).toBe(STORAGE_PROXY_SANDBOX_CSP);
    }

    // 5. Upstream 3xx redirect blocked with 502
    const redirRes = await GET(
      new Request('http://127.0.0.1:3000/storage/atelier-public/redir.webp'),
      { params: Promise.resolve({ bucket: 'atelier-public', key: ['redir.webp'] }) },
    );
    expect(redirRes.status).toBe(502);
  });
});

describe('shared-web/iso-qr', () => {
  it('encodes deterministic ISO/IEC 18004 QR matrices with finder patterns and payload sensitivity', () => {
    const urlA = 'https://www.tryvibefashion.vn/bien-lai/0193c9d0-1234-7000-8000-123456789abc.abcdef';
    const urlB = 'https://www.tryvibefashion.vn/bien-lai/0193c9d0-1234-7000-8000-123456789abc.abcdeg';

    const qr1 = encodeIsoQrMatrix(urlA);
    const qr2 = encodeIsoQrMatrix(urlA);
    const qrB = encodeIsoQrMatrix(urlB);

    expect(qr1.version).toBeGreaterThanOrEqual(1);
    expect(qr1.version).toBeLessThanOrEqual(12);
    expect(qr1.size).toBe(17 + 4 * qr1.version);
    expect(qr1.modules.length).toBe(qr1.size);
    expect(qr1.modules).toEqual(qr2.modules);
    expect(qr1.modules).not.toEqual(qrB.modules);

    // Verify 7x7 finder corners (top-left, top-right, bottom-left) + dark module
    for (const [topR, leftC] of [
      [0, 0],
      [0, qr1.size - 7],
      [qr1.size - 7, 0],
    ] as const) {
      expect(qr1.modules[topR]?.[leftC]).toBe(true);
      expect(qr1.modules[topR + 1]?.[leftC + 1]).toBe(false);
      expect(qr1.modules[topR + 3]?.[leftC + 3]).toBe(true);
    }
    expect(qr1.modules[qr1.size - 8]?.[8]).toBe(true);

    // Empty input falls back cleanly to default TryVibe URL
    expect(encodeIsoQrMatrix('')).toEqual(
      encodeIsoQrMatrix('https://www.tryvibefashion.vn'),
    );
  });
});

describe('shared-web/chat-markdown', () => {
  it('SEC-18: rejects backslash authority, protocol-relative, control chars, and dangerous schemes in isSafeHref', () => {
    const unsafeHrefs = [
      '/\\evil.com',
      '/\\evil.com/orders',
      '/%5Cevil.com',
      '/%5cevil.com/orders',
      '//evil.com',
      '///evil.com',
      '/\t/evil.com',
      '/orders\r\nx=1',
      '/orders\x00evil',
      'javascript:alert(1)',
      'data:text/html,hi',
      'vbscript:msgbox(1)',
      '   ',
    ];
    for (const href of unsafeHrefs) {
      expect(isSafeHref(href), `should reject ${JSON.stringify(href)}`).toBe(false);
    }

    expect(isSafeHref('/orders?code=ORD-1')).toBe(true);
    expect(isSafeHref('https://tryvibe.vn/bo-suu-tap')).toBe(true);
    expect(isSafeHref('http://localhost:3000/san-pham')).toBe(true);
  });

  it('parses headings, tables, lists, blockquotes, hr, and inline tokens safely', () => {
    const md = [
      '# Tóm tắt đơn hàng',
      '',
      '| SKU | Giá |',
      '| --- | ---: |',
      '| TV-01 | **1.200.000₫** |',
      '',
      '> Ghi chú `VIP`',
      '',
      '- Mục *một*',
      '- Mục ***hai***',
      '',
      '1. Bước đầu',
      '---',
      'Xem [Đơn giả](/\\evil.com) và [Đơn thật](/orders?id=1) cùng [Web](https://tryvibe.vn).',
    ].join('\n');

    const blocks = parseMarkdownBlocks(md);
    expect(blocks.map((b) => b.type)).toEqual([
      'heading',
      'table',
      'blockquote',
      'ul',
      'ol',
      'hr',
      'paragraph',
    ]);

    const paragraph = blocks[6];
    expect(paragraph?.type).toBe('paragraph');
    if (paragraph?.type === 'paragraph') {
      const tokens = tokenizeInlineMarkdown(paragraph.lines[0]!);
      const links = tokens.filter((t) => t.type === 'link');
      expect(links).toEqual([
        { type: 'link', label: 'Đơn thật', href: '/orders?id=1', external: false },
        { type: 'link', label: 'Web', href: 'https://tryvibe.vn', external: true },
      ]);
      // Unsafe link remains plain text
      expect(tokens.some((t) => t.type === 'text' && t.text.includes('/\\evil.com'))).toBe(true);
    }
  });
});

describe('Stage 4A shared primitives (foldVietnamese, boundedMapSet, copyTextWithFallback, IP/SSRF, chatbot-normalizers)', () => {
  it('folds Vietnamese diacritics, enforces boundedMapSet LRU/expiry, and handles SSR clipboard fallback safely', async () => {
    expect(foldVietnamese('  Áo Khoác Đũi — Thủ Đức  ')).toBe('ao khoac dui — thu duc');
    expect(foldVietnameseAscii('Thủ Đức — TP. Hồ Chí Minh!')).toBe('thu duc tp ho chi minh');
    expect(foldVietnamese(null)).toBe('');

    const map = new Map<string, { exp: boolean }>();
    boundedMapSet(map, 'a', { exp: true }, 2);
    boundedMapSet(map, 'b', { exp: false }, 2);
    boundedMapSet(map, 'c', { exp: false }, 2, (v) => v.exp);
    expect(Array.from(map.keys())).toEqual(['b', 'c']);
    boundedMapSet(map, 'd', { exp: false }, 2);
    expect(Array.from(map.keys())).toEqual(['c', 'd']);

    expect(await copyTextWithFallback('')).toBe(false);
    // In Node/Vitest without navigator.clipboard or DOM document, returns false cleanly
    expect(await copyTextWithFallback('ORD-2026-0001')).toBe(false);
  });

  it('normalizes IPv4/IPv6/mapped-IPv4, checks CIDR membership, extracts trusted client IP, and blocks SSRF ranges', () => {
    expect(normalizeIpAddress(' [::ffff:127.0.0.1] ')).toBe('127.0.0.1');
    expect(normalizeIpAddress('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(normalizeIpAddress('fe80::1%eth0')).toBe('fe80::1');
    expect(normalizeIpAddress('not-an-ip')).toBeNull();

    expect(isIpInCidr('10.24.5.9', '10.0.0.0/8')).toBe(true);
    expect(isIpInCidr('172.32.0.1', '172.16.0.0/12')).toBe(false);
    expect(isIpInCidr('::ffff:10.0.0.5', '10.0.0.0/8')).toBe(true);
    expect(isIpInCidr('2001:db8::abcd', '2001:db8::/32')).toBe(true);
    expect(parseTrustProxyCidrs('127.0.0.1/32, ::1/128, invalid')).toEqual([
      '127.0.0.1/32',
      '::1/128',
    ]);

    expect(
      extractTrustedClientIp(
        {
          socket: { remoteAddress: '203.113.10.5' },
          headers: { 'x-forwarded-for': '1.2.3.4' },
        },
        ['127.0.0.1/32'],
      ),
    ).toBe('203.113.10.5');
    expect(
      extractTrustedClientIp(
        {
          socket: { remoteAddress: '127.0.0.1' },
          headers: { 'x-forwarded-for': '8.8.8.8, 198.51.100.9, 127.0.0.1' },
        },
        ['127.0.0.1/32'],
      ),
    ).toBe('198.51.100.9');

    for (const blocked of [
      '127.0.0.1',
      '10.0.0.8',
      '172.16.5.4',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.10.2',
      '::1',
      '::',
      '::ffff:169.254.169.254',
      '::ffff:7f00:1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      '64:ff9b::10.0.0.1',
      '0x7f000001',
      '2130706433',
      '0177.0.0.1',
    ]) {
      expect(isPrivateOrReservedIpAddress(blocked), blocked).toBe(true);
    }
    expect(isPrivateOrReservedIpAddress('8.8.8.8')).toBe(false);
    expect(isPrivateOrReservedIpAddress('2606:4700:4700::1111')).toBe(false);
  });

  it('normalizes all 11+ shared Chatbot DTOs across snake_case/camelCase while stripping Layer-5 cost fields', () => {
    const res = normalizeRecommendedResolution({
      action_type: ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER,
      label: 'Khôi phục đơn & tặng voucher',
      reason: 'Thanh toán trễ sau khi đơn tự hủy',
      order_code: 'ORD-2026-8801',
      voucher_amount_vnd: 50_000,
      requires_step_up_mfa: true,
    });
    expect(res?.actionType).toBe(ChatCompensationActionType.RESTORE_ORDER_AND_VOUCHER);
    expect(res?.voucherAmountVnd).toBe(50_000);
    expect(res?.requiresStepUpMfa).toBe(true);

    const comp = normalizeCompensationResult({
      voucher_code: 'COMP50K',
      voucher_amount_vnd: 50_000,
      executed_by: 'Agent Lan',
      executed_at: '2026-12-26T04:00:00.000Z',
    });
    expect(comp?.actionType).toBe(ChatCompensationActionType.VOUCHER_ONLY);
    expect(comp?.voucherCode).toBe('COMP50K');

    const sem = normalizeReceiptSemanticExtraction({
      document_class: ReceiptDocumentClass.BANK_TRANSFER_RECEIPT,
      receipt_confidence: 0.94,
      extracted_amount_vnd: 1_450_000,
      receiver_account_last4: '8899',
    });
    expect(sem?.isFinancialReceipt).toBe(true);
    expect(sem?.receiverAccountLast4).toBe('8899');

    const cross = normalizeErpReceiptCrossCheck({
      matched_order_code: 'ORD-2026-8801',
      expected_order_total_vnd: 1_450_000,
      extracted_amount_vnd: 1_450_000,
      amount_delta_vnd: 0,
      receiver_verified: true,
      match_status: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
      checked_at: '2026-12-26T04:00:00.000Z',
    });
    expect(cross?.matchStatus).toBe(ErpReceiptCrossCheckMatchStatus.EXACT_MATCH);

    const abuse = normalizeAbuseStrikeSnapshot({
      strike_count: 2,
      restriction_level: AbuseRestrictionLevel.UPLOAD_COOLDOWN,
      remaining_uploads_before_cooldown: 0,
    });
    expect(abuse?.restrictionLevel).toBe(AbuseRestrictionLevel.UPLOAD_COOLDOWN);

    const summary = normalizeReceiptVerificationSummary({
      outcome: ReceiptVerificationOutcome.VERIFIED_MATCH,
      latest_verdict: ReceiptForensicsVerdict.VERIFIED_RECEIPT_MATCH,
      match_status: ErpReceiptCrossCheckMatchStatus.EXACT_MATCH,
      extracted_amount_vnd: 1_450_000,
      expected_order_total_vnd: 1_450_000,
      amount_delta_vnd: 0,
    });
    expect(summary?.outcome).toBe(ReceiptVerificationOutcome.VERIFIED_MATCH);

    const refs = normalizeExtractedPurchaseReferences({
      order_codes: ['ORD-2026-8801'],
      extracted_amount_vnd: 1_450_000,
    });
    expect(refs?.orderCodes).toEqual(['ORD-2026-8801']);

    const snapItem = normalizeCustomerOrderSnapshotItem({
      order_code: 'ORD-2026-8801',
      order_status: 'DELIVERED',
      return_eligible: true,
      cost_price_vnd: 400_000,
      wac_vnd: 390_000,
    });
    expect(snapItem?.returnReasonCode).toBe(OrderReturnEligibilityReason.ELIGIBLE);
    expect(JSON.stringify(snapItem)).not.toContain('cost_price_vnd');

    const profile = normalizeCustomerOrderProfile({
      identity_state: CustomerOrderProfileIdentityState.AUTHENTICATED_CUSTOMER,
      recent_orders: [
        {
          order_code: 'ORD-2026-8801',
          order_status: 'DELIVERED',
          return_eligible: true,
          costPriceVnd: 400_000,
        },
      ],
      legitimacy_verdict: CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER,
      recommended_action: CustomerOrderProfileRecommendedAction.PROCEED_NORMAL,
      checked_at: '2026-12-26T04:00:00.000Z',
    });
    expect(profile?.totalOrders).toBe(1);
    expect(JSON.stringify(profile)).not.toContain('costPriceVnd');

    const verifiedCtx = normalizeVerifiedOrderProofContext({
      matched: true,
      order_code: 'ORD-2026-8801',
      grand_total_vnd: 1_450_000,
      extracted_amount_vnd: 1_400_000,
      customer_phone: '0905123345',
      return_policy: { window_days: 7, days_since_delivery: 2, eligible: true },
      items: [
        {
          order_item_id: 'oi-1',
          product_name: 'Áo Blazer',
          qty: 1,
          remaining_returnable_qty: 1,
          is_returnable: true,
          unit_price_vnd: 1_450_000,
          cost_price_vnd: 500_000,
        },
      ],
    });
    expect(verifiedCtx?.amountDiffVnd).toBe(-50_000);
    expect(verifiedCtx?.customerPhone).toBe('0905123345');
    expect(JSON.stringify(verifiedCtx)).not.toContain('cost_price_vnd');

    const sizeCtx = normalizeSizeExchangeSessionContext({
      order_code: 'ORD-2026-8801',
      current_size: 'M',
      target_size: 'L',
      target_available_qty: 4,
      resolution_status: SizeExchangeResolutionStatus.READY_TO_EXCHANGE,
      fit_direction: SizeExchangeFitDirection.LARGER,
      cost_price_vnd: 500_000,
    });
    expect(sizeCtx?.targetSize).toBe('L');
    expect(JSON.stringify(sizeCtx)).not.toContain('cost_price_vnd');

    const card = normalizeHandoverSummaryCard({
      issue_category: 'Đối soát biên lai',
      risk_level: 'HIGH',
      customer_order_profile_jsonb: profile,
      receipt_verification_summary: summary,
      size_exchange_context_jsonb: sizeCtx,
    });
    expect(card?.legitimacyVerdict).toBe(CustomerLegitimacyVerdict.VERIFIED_ORDER_OWNER);
    expect(card?.sizeExchangeContext?.targetSize).toBe('L');
  });
});
