import { describe, expect, it } from 'vitest';
import { maskPii, maskPiiWithReport } from './guardrails';

describe('Layer 6 Guardrails — SEC-15 Vietnamese Phone (4-3-3 & 02x Landline) and Spaced CCCD PII Redaction', () => {
  it('masks Vietnamese 4-3-3 / 3-3-4 mobile numbers, +84 international numbers, and 02x 11-digit landlines', () => {
    const mobile433 = maskPiiWithReport(
      'Liên hệ khách qua 0901 234 567, 0987.654.321, 0912-345-678 hoặc 090 123 4567.',
    );
    expect(mobile433.phoneCount).toBe(4);
    expect(mobile433.cccdCount).toBe(0);
    expect(mobile433.piiMaskedTypes).toEqual(['PHONE']);
    expect(mobile433.maskedText).toBe(
      'Liên hệ khách qua [REDACTED_PHONE], [REDACTED_PHONE], [REDACTED_PHONE] hoặc [REDACTED_PHONE].',
    );

    const intlMobile = maskPiiWithReport('Zalo quốc tế +84 901 234 567 hoặc +84 90 123 4567.');
    expect(intlMobile.phoneCount).toBe(2);
    expect(intlMobile.piiMaskedTypes).toEqual(['PHONE']);
    expect(intlMobile.maskedText).toBe('Zalo quốc tế [REDACTED_PHONE] hoặc [REDACTED_PHONE].');

    const landlines = maskPiiWithReport(
      'Tổng đài cửa hàng TP.HCM 028 3822 1234, Hà Nội 024.3936.1234, Đà Nẵng 0236 3888 999 và +84 28 3822 1234.',
    );
    expect(landlines.phoneCount).toBe(4);
    expect(landlines.cccdCount).toBe(0);
    expect(landlines.piiMaskedTypes).toEqual(['PHONE']);
    expect(landlines.maskedText).not.toContain('3822 1234');
    expect(landlines.maskedText).not.toContain('3936.1234');
    expect(landlines.maskedText).not.toContain('3888 999');
  });

  it('masks standalone spaced, hyphenated, and dotted 12-digit VN CCCD numbers without colliding with phones or bank cards', () => {
    const spacedCccd = maskPiiWithReport(
      'Mã căn cước khách gửi: 079 201 001 234, bản phụ 079-201-001-234, 079.201.001.234 và 079 2 01 001234.',
    );
    expect(spacedCccd.cccdCount).toBe(4);
    expect(spacedCccd.phoneCount).toBe(0);
    expect(spacedCccd.bankCardCount).toBe(0);
    expect(spacedCccd.piiMaskedTypes).toEqual(['CCCD']);
    expect(spacedCccd.maskedText).toBe(
      'Mã căn cước khách gửi: [REDACTED_CCCD], bản phụ [REDACTED_CCCD], [REDACTED_CCCD] và [REDACTED_CCCD].',
    );

    const mixedAll = maskPiiWithReport(
      'Khách gửi CCCD 079 201 001 234 (và standalone 001 098 012 345), SĐT di động 0901 234 567 / +84 901 234 567, máy bàn 028 3822 1234, thẻ 4532 0151 1283 0366.',
    );
    expect(mixedAll.cccdCount).toBe(2);
    expect(mixedAll.phoneCount).toBe(3);
    expect(mixedAll.bankCardCount).toBe(1);
    expect(mixedAll.piiMaskedTypes).toEqual(['PHONE', 'CCCD', 'BANK_CARD']);
    expect(maskPii('079 201 001 234 | 0901 234 567 | +84 901 234 567 | 028 3822 1234')).toBe(
      '[REDACTED_CCCD] | [REDACTED_PHONE] | [REDACTED_PHONE] | [REDACTED_PHONE]',
    );
  });

  it('does NOT over-mask prices, order codes, receipt codes, dates, body dimensions, SKU codes, or invalid telecom prefixes', () => {
    const safeInputs = [
      'Áo blazer linen giá 2.890.000₫ cho đơn ORD-2026-123456 kèm biên lai BL-2026-000123.',
      'Ngày giao dự kiến 09-12-2026 lúc 10:30 hoặc 08.11.2026 14:00 cho mã SKU AT-AOBLLI-C1-M.',
      'Khách cao 190cm (hoặc 1m62) nặng 52kg số đo 86-64-92 hỏi mẫu SKU-0123456789.',
      'Mã tham chiếu không phải đầu số viễn thông VN: 0123 456 789 và 0412 345 678.',
    ];

    for (const sample of safeInputs) {
      const report = maskPiiWithReport(sample);
      expect(report.maskedText, `Unexpected false-positive redaction on: ${sample}`).toBe(sample);
      expect(report.totalRedactions).toBe(0);
      expect(report.piiMaskedTypes).toEqual([]);
    }
  });
});
