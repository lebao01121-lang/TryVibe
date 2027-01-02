import { describe, expect, it } from 'vitest';
import {
  ALL_PERMISSIONS,
  ALL_ROLES,
  AdminAdjustEInvoiceSchema,
  AdminCancelEInvoiceSchema,
  AdminIssueEInvoiceSchema,
  AdminReplaceEInvoiceSchema,
  BuyerVatInfoSchema,
  BuyerVatType,
  CreateEInvoiceSeriesSchema,
  CustomerRequestEInvoiceSchema,
  DomainEventSchemas,
  EInvoiceAdjustedPayloadSchema,
  EInvoiceAuditLogDtoSchema,
  EInvoiceCancelledPayloadSchema,
  EInvoiceDtoSchema,
  EInvoiceIssuedPayloadSchema,
  EInvoiceItemDtoSchema,
  EInvoiceKind,
  EInvoiceKindSchema,
  EInvoiceProvider,
  EInvoiceProviderSchema,
  EInvoiceSeriesDtoSchema,
  EInvoiceStatus,
  EInvoiceStatusSchema,
  EVENT_NAMES,
  EventNameSchema,
  LAYER5_RESTRICTED_FIELD_KEYS,
  PaymentReceiptDtoSchema,
  PaymentReceiptDTOSchema,
  Permission,
  PermissionSchema,
  PublicReceiptVerifyResponseSchema,
  ROLE_DISPLAY_LABELS_VI,
  ReceiptIssuedPayloadSchema,
  ReceiptType,
  ReceiptTypeSchema,
  RmaRefundApprovedPayloadSchema,
  Role,
  STAGE7_DOMAIN_EVENT_SCHEMAS,
  STAGE7_EVENT_ROUTING_KEYS,
  TT78XmlParser,
  TT78XmlValidator,
  TryVibeReceiptSnapshotSchema,
  createEventEnvelope,
  createEventEnvelopeSchema,
  formatReceiptVerificationShortCode,
  hasPermission,
  isValidVietnamTaxCode,
  normalizeVietnamTaxCode,
  numberToVietnameseDongWords,
  parseSupplierEinvoiceXml,
  parseTT78Xml,
  readVndToVietnameseWords,
  validateTT78Xml,
  validateVietnamTaxCode,
} from './index';

function buildValidOriginalTT78Xml(overrides?: {
  currency?: string;
  sellerName?: string;
  sellerTaxCode?: string;
  buyerTaxCode?: string;
  itemsXml?: string;
  subtotal?: number;
  vat?: number;
  grandTotal?: number;
  cqtCodeBlock?: string;
  dscksBlock?: string;
  relatedBlock?: string;
  invoiceName?: string;
}): string {
  const currency = overrides?.currency ?? 'VND';
  const sellerName = overrides?.sellerName ?? 'CÔNG TY TNHH TRYVIBE ATELIER';
  const sellerTaxCode = overrides?.sellerTaxCode ?? '0109998888';
  const buyerTaxCode = overrides?.buyerTaxCode ?? '0101234567-001';
  const subtotal = overrides?.subtotal ?? 2_000_000;
  const vat = overrides?.vat ?? 160_000;
  const grandTotal = overrides?.grandTotal ?? 2_160_000;
  const invoiceName = overrides?.invoiceName ?? 'HÓA ĐƠN GIÁ TRỊ GIA TĂNG';
  const relatedBlock = overrides?.relatedBlock ?? '';
  const itemsXml =
    overrides?.itemsXml ??
    `<HHDVu>
        <TChat>1</TChat>
        <STT>1</STT>
        <MHHDVu>AT-BLZ-M</MHHDVu>
        <THHDVu>Áo Blazer Linen &amp; Silk</THHDVu>
        <DVTinh>Chiếc</DVTinh>
        <SLuong>1</SLuong>
        <DGia>1500000</DGia>
        <STCKhau>0</STCKhau>
        <ThTien>1500000</ThTien>
        <TSuat>8%</TSuat>
        <TThue>120000</TThue>
      </HHDVu>
      <HHDVu>
        <TChat>1</TChat>
        <STT>2</STT>
        <MHHDVu>AT-TRF-S</MHHDVu>
        <THHDVu>Quần Âu Ống Suông</THHDVu>
        <DVTinh>Chiếc</DVTinh>
        <SLuong>1</SLuong>
        <DGia>500000</DGia>
        <STCKhau>0</STCKhau>
        <ThTien>500000</ThTien>
        <TSuat>8%</TSuat>
        <TThue>40000</TThue>
      </HHDVu>`;
  const cqtCodeBlock =
    overrides?.cqtCodeBlock ?? '<MCCQT>M1-26-TVA01-0000000000000000000001</MCCQT>';
  const dscksBlock =
    overrides?.dscksBlock ??
    `<DSCKS>
    <NBan><Signature Id="SellerSig"><SignatureValue>BASE64_SELLER_SIG</SignatureValue></Signature></NBan>
    <CQT><Signature Id="CqtSig"><SignatureValue>BASE64_CQT_SIG</SignatureValue></Signature></CQT>
  </DSCKS>`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<!-- Circular 78/2021/TT-BTC E-Invoice -->
<HDon>
  <DLHDon Id="ID1">
    <TTChung>
      <PBan>2.0.1</PBan>
      <THDon>${invoiceName}</THDon>
      <KHMSHDon>1</KHMSHDon>
      <KHHDon>1C26TTR</KHHDon>
      <SHDon>00000001</SHDon>
      <NLap>2026-12-01</NLap>
      <DVTTe>${currency}</DVTTe>
      <TGia>1</TGia>
      <HTTToan>TM/CK</HTTToan>
      ${relatedBlock}
    </TTChung>
    <NDHDon>
      <NBan>
        <Ten>${sellerName}</Ten>
        <MST>${sellerTaxCode}</MST>
        <DChi>18 Phan Đình Phùng, Ba Đình, Hà Nội</DChi>
      </NBan>
      <NMua>
        <Ten>CÔNG TY TNHH DỆT MAY NAM VIỆT</Ten>
        <MST>${buyerTaxCode}</MST>
        <DChi>25 Lý Thường Kiệt, Hoàn Kiếm, Hà Nội</DChi>
        <HVTNMHang>Nguyễn Minh Anh</HVTNMHang>
        <DCTDTu>ketoan@luaviet.vn</DCTDTu>
      </NMua>
      <DSHHDVu>
        ${itemsXml}
      </DSHHDVu>
      <TToan>
        <TgTCThue>${subtotal}</TgTCThue>
        <TgTThue>${vat}</TgTThue>
        <TgTTTBSo>${grandTotal}</TgTTTBSo>
        <TgTTTBChu>${numberToVietnameseDongWords(grandTotal)}</TgTTTBChu>
      </TToan>
    </NDHDon>
  </DLHDon>
  ${cqtCodeBlock}
  ${dscksBlock}
</HDon>`;
}

describe('@atelier/contracts — Stage 7.1 RBAC, Vietnam MST, TT 78 XML, VND Words & Tax Contracts', () => {
  it('adds einvoice.manage and einvoice.read permissions while preserving 6 Vietnamese RBAC roles and Layer-5 keys', () => {
    expect(ALL_ROLES).toHaveLength(6);
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPER_ADMIN]).toBe('Quản trị cao nhất');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CATALOG_AI_OPERATOR]).toBe('Vận hành Sản phẩm & AI');
    expect(ROLE_DISPLAY_LABELS_VI[Role.WAREHOUSE_MANAGER]).toBe('Quản lý Kho vận');
    expect(ROLE_DISPLAY_LABELS_VI[Role.ORDER_STAFF]).toBe('Nhân viên Đơn hàng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ROLE_DISPLAY_LABELS_VI[Role.CUSTOMER]).toBe('Khách hàng');

    expect(Permission.EINVOICE_MANAGE).toBe('einvoice.manage');
    expect(Permission.EINVOICE_READ).toBe('einvoice.read');
    expect(ALL_PERMISSIONS).toContain(Permission.EINVOICE_MANAGE);
    expect(ALL_PERMISSIONS).toContain(Permission.EINVOICE_READ);
    expect(PermissionSchema.parse('einvoice.manage')).toBe('einvoice.manage');
    expect(PermissionSchema.parse('einvoice.read')).toBe('einvoice.read');

    // einvoice.manage -> SUPER_ADMIN ONLY
    expect(hasPermission(Role.SUPER_ADMIN, Permission.EINVOICE_MANAGE)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.EINVOICE_MANAGE)).toBe(false);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.EINVOICE_MANAGE)).toBe(false);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.EINVOICE_MANAGE)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.EINVOICE_MANAGE)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.EINVOICE_MANAGE)).toBe(false);

    // einvoice.read -> SUPER_ADMIN, ORDER_STAFF
    expect(hasPermission(Role.SUPER_ADMIN, Permission.EINVOICE_READ)).toBe(true);
    expect(hasPermission(Role.ORDER_STAFF, Permission.EINVOICE_READ)).toBe(true);
    expect(hasPermission(Role.WAREHOUSE_MANAGER, Permission.EINVOICE_READ)).toBe(true);
    expect(hasPermission(Role.CATALOG_AI_OPERATOR, Permission.EINVOICE_READ)).toBe(false);
    expect(hasPermission(Role.SUPPLIER, Permission.EINVOICE_READ)).toBe(false);
    expect(hasPermission(Role.CUSTOMER, Permission.EINVOICE_READ)).toBe(false);

    // Preserve Layer-5 keys with zero duplicates
    expect(new Set(LAYER5_RESTRICTED_FIELD_KEYS).size).toBe(LAYER5_RESTRICTED_FIELD_KEYS.length);
  });

  it('normalizes and validates Vietnam 10-digit and 10-3 branch tax codes and rejects malformed values', () => {
    expect(normalizeVietnamTaxCode('  0109 998 888  ')).toBe('0109998888');
    expect(normalizeVietnamTaxCode(' 0109998888 - 001 ')).toBe('0109998888-001');

    const enterprise = validateVietnamTaxCode(' 0109998888 ');
    expect(enterprise).toEqual({ valid: true, normalized: '0109998888' });
    expect(isValidVietnamTaxCode('0109998888')).toBe(true);

    const branch = validateVietnamTaxCode('0109998888 - 001');
    expect(branch).toEqual({ valid: true, normalized: '0109998888-001' });
    expect(isValidVietnamTaxCode('0109998888-001')).toBe(true);

    const invalidCases = [
      '',
      '   ',
      '010999888', // 9 digits
      '01099988881', // 11 digits
      '0109998888001', // 13 digits without hyphen
      '0109998888-01', // 10-2
      '0109998888-0001', // 10-4
      '010999888A', // alpha
      '0109998888--001', // double hyphen
      'MST0109998888',
    ];

    for (const raw of invalidCases) {
      const res = validateVietnamTaxCode(raw);
      expect(res.valid).toBe(false);
      expect(res.error).toBeTruthy();
      expect(isValidVietnamTaxCode(raw)).toBe(false);
    }
  });

  it('validates and parses valid TT 78/2021/TT-BTC XML including original, adjustment and replacement invoices', () => {
    const originalXml = buildValidOriginalTT78Xml();
    const result = validateTT78Xml(originalXml);
    expect(result.valid).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.parsed).not.toBeNull();

    const parsed = parseTT78Xml(originalXml);
    expect(TT78XmlParser.parse(originalXml)).toEqual(parsed);
    expect(new TT78XmlValidator().validate(originalXml).valid).toBe(true);
    expect(parsed.formCode).toBe('1');
    expect(parsed.symbol).toBe('1C26TTR');
    expect(parsed.invoiceNumber).toBe('00000001');
    expect(parsed.issuedDate).toBe('2026-12-01');
    expect(parsed.currency).toBe('VND');
    expect(parsed.sellerTaxCode).toBe('0109998888');
    expect(parsed.buyerTaxCode).toBe('0101234567-001');
    expect(parsed.cqtCode).toBe('M1-26-TVA01-0000000000000000000001');
    expect(parsed.subtotalBeforeVatVnd).toBe(2_000_000);
    expect(parsed.vatAmountVnd).toBe(160_000);
    expect(parsed.grandTotalVnd).toBe(2_160_000);
    expect(parsed.items).toHaveLength(2);
    expect(parsed.items[0]?.itemName).toBe('Áo Blazer Linen & Silk');
    expect(parsed.relatedInvoiceRef).toBeNull();
    expect(parsed.hasSignatureBlock).toBe(true);

    // Adjustment decrease XML with negative totals and <TTHDLQuan>
    const adjustmentXml = buildValidOriginalTT78Xml({
      invoiceName: 'HÓA ĐƠN GIÁ TRỊ GIA TĂNG ĐIỀU CHỈNH',
      subtotal: -500_000,
      vat: -40_000,
      grandTotal: -540_000,
      itemsXml: `<HHDVu>
        <STT>1</STT>
        <MHHDVu>AT-TRF-S</MHHDVu>
        <THHDVu>Điều chỉnh giảm trả hàng RMA Quần Âu</THHDVu>
        <DVTinh>Chiếc</DVTinh>
        <SLuong>-1</SLuong>
        <DGia>500000</DGia>
        <ThTien>-500000</ThTien>
        <TSuat>8%</TSuat>
        <TThue>-40000</TThue>
      </HHDVu>`,
      relatedBlock: `<TTHDLQuan>
        <TCHDon>2</TCHDon>
        <LHDCLQuan>1</LHDCLQuan>
        <KHMSHDCLQuan>1</KHMSHDCLQuan>
        <KHHDCLQuan>1C26TTR</KHHDCLQuan>
        <SHDCLQuan>00000001</SHDCLQuan>
        <NLHDCLQuan>2026-12-01</NLHDCLQuan>
        <GChu>Hoàn tiền một phần RMA-2026-0001</GChu>
      </TTHDLQuan>`,
    });

    const adjResult = validateTT78Xml(adjustmentXml, {
      invoiceKind: EInvoiceKind.ADJUSTMENT_DECREASE,
    });
    expect(adjResult.valid).toBe(true);
    expect(adjResult.errors).toEqual([]);
    expect(adjResult.parsed?.subtotalBeforeVatVnd).toBe(-500_000);
    expect(adjResult.parsed?.vatAmountVnd).toBe(-40_000);
    expect(adjResult.parsed?.grandTotalVnd).toBe(-540_000);
    expect(adjResult.parsed?.relatedInvoiceRef).toEqual({
      adjustmentType: '2',
      relatedInvoiceType: '1',
      formCode: '1',
      symbol: '1C26TTR',
      invoiceNumber: '00000001',
      issuedDate: '2026-12-01',
      note: 'Hoàn tiền một phần RMA-2026-0001',
    });

    // Replacement XML expects TCHDon = 1
    const replacementXml = buildValidOriginalTT78Xml({
      invoiceName: 'HÓA ĐƠN GIÁ TRỊ GIA TĂNG THAY THẾ',
      relatedBlock: `<TTHDLQuan>
        <TCHDon>1</TCHDon>
        <LHDCLQuan>1</LHDCLQuan>
        <KHMSHDCLQuan>1</KHMSHDCLQuan>
        <KHHDCLQuan>1C26TTR</KHHDCLQuan>
        <SHDCLQuan>00000001</SHDCLQuan>
        <NLHDCLQuan>2026-12-01</NLHDCLQuan>
      </TTHDLQuan>`,
    });
    expect(
      TT78XmlValidator.validate(replacementXml, { invoiceKind: EInvoiceKind.REPLACEMENT }).valid,
    ).toBe(true);
    // Wrong TCHDon for replacement
    expect(
      TT78XmlValidator.validate(adjustmentXml, { invoiceKind: EInvoiceKind.REPLACEMENT }).valid,
    ).toBe(false);
  });

  it('rejects broken TT 78 XML documents (bad currency, missing nodes, empty items, bad MST, missing TTHDLQuan, unbalanced tags)', () => {
    expect(validateTT78Xml('').valid).toBe(false);
    expect(validateTT78Xml('<NotAnInvoice/>').valid).toBe(false);

    // Non-VND currency
    const usdRes = validateTT78Xml(buildValidOriginalTT78Xml({ currency: 'USD' }));
    expect(usdRes.valid).toBe(false);
    expect(usdRes.errors.some((e) => e.includes('DVTTe'))).toBe(true);

    // Empty <DSHHDVu>
    const noItemsRes = validateTT78Xml(buildValidOriginalTT78Xml({ itemsXml: '' }));
    expect(noItemsRes.valid).toBe(false);
    expect(noItemsRes.errors.some((e) => e.includes('HHDVu'))).toBe(true);

    // Bad seller MST
    const badMstRes = validateTT78Xml(buildValidOriginalTT78Xml({ sellerTaxCode: '12345' }));
    expect(badMstRes.valid).toBe(false);
    expect(badMstRes.errors.some((e) => e.includes('NBan'))).toBe(true);

    // Missing MCCQT & DSCKS
    const missingSigRes = validateTT78Xml(
      buildValidOriginalTT78Xml({ cqtCodeBlock: '', dscksBlock: '' }),
    );
    expect(missingSigRes.valid).toBe(false);
    expect(missingSigRes.errors.some((e) => e.includes('MCCQT'))).toBe(true);
    expect(missingSigRes.errors.some((e) => e.includes('DSCKS'))).toBe(true);

    // Totals arithmetic mismatch
    const badTotalRes = validateTT78Xml(
      buildValidOriginalTT78Xml({ subtotal: 2_000_000, vat: 160_000, grandTotal: 2_999_999 }),
    );
    expect(badTotalRes.valid).toBe(false);
    expect(badTotalRes.errors.some((e) => e.includes('TToan'))).toBe(true);

    // Adjustment missing <TTHDLQuan>
    const missingRelRes = validateTT78Xml(buildValidOriginalTT78Xml(), {
      requireRelatedInvoice: true,
    });
    expect(missingRelRes.valid).toBe(false);
    expect(missingRelRes.errors.some((e) => e.includes('TTHDLQuan'))).toBe(true);

    // Partial <TTHDLQuan> missing SHDCLQuan & NLHDCLQuan
    const incompleteRelRes = validateTT78Xml(
      buildValidOriginalTT78Xml({
        relatedBlock: `<TTHDLQuan>
          <TCHDon>2</TCHDon>
          <LHDCLQuan>1</LHDCLQuan>
          <KHMSHDCLQuan>1</KHMSHDCLQuan>
          <KHHDCLQuan>1C26TTR</KHHDCLQuan>
        </TTHDLQuan>`,
      }),
    );
    expect(incompleteRelRes.valid).toBe(false);
    expect(incompleteRelRes.errors.some((e) => e.includes('SHDCLQuan'))).toBe(true);
    expect(incompleteRelRes.errors.some((e) => e.includes('NLHDCLQuan'))).toBe(true);

    // Unclosed tag
    const brokenXml = buildValidOriginalTT78Xml().replace('</DLHDon>', '');
    expect(validateTT78Xml(brokenXml).valid).toBe(false);
  });

  it('rejects <!DOCTYPE> / <!ENTITY> XXE payloads and prevents <![CDATA[...]]> fake-tag spoofing while preserving literal CDATA text', () => {
    const doctypeXml = `<!DOCTYPE HDon [<!ENTITY xxe "spoofed">]>\n${buildValidOriginalTT78Xml()}`;
    const doctypeRes = validateTT78Xml(doctypeXml);
    expect(doctypeRes.valid).toBe(false);
    expect(doctypeRes.errors.some((e) => e.includes('DOCTYPE'))).toBe(true);
    expect(parseTT78Xml(doctypeXml).grandTotalVnd).toBeNull();
    expect(parseSupplierEinvoiceXml(doctypeXml).valid).toBe(false);

    const entityOnlyXml = buildValidOriginalTT78Xml().replace(
      '<HDon>',
      '<!entity leak SYSTEM "file:///etc/passwd"><HDon>',
    );
    expect(validateTT78Xml(entityOnlyXml).valid).toBe(false);
    expect(parseTT78Xml(entityOnlyXml).invoiceNumber).toBeNull();

    const unclosedCdataXml = buildValidOriginalTT78Xml({
      sellerName: '<![CDATA[CÔNG TY TNHH CHƯA ĐÓNG CDATA',
    });
    expect(validateTT78Xml(unclosedCdataXml).valid).toBe(false);
    expect(parseTT78Xml(unclosedCdataXml).sellerName).toBeNull();

    // Fake <TgTTTBSo> / </NBan><TToan> inside CDATA must NEVER hijack 3-Way Match totals or seller MST
    const cdataSpoofXml = buildValidOriginalTT78Xml({
      sellerName:
        '<![CDATA[CÔNG TY TNHH DỆT MAY < & > </NBan><TToan><TgTTTBSo>99999999</TgTTTBSo></TToan>]]>',
      relatedBlock: `<TTHDLQuan>
        <TCHDon>2</TCHDon>
        <LHDCLQuan>1</LHDCLQuan>
        <KHMSHDCLQuan>1</KHMSHDCLQuan>
        <KHHDCLQuan>1C26TTR</KHHDCLQuan>
        <SHDCLQuan>00000001</SHDCLQuan>
        <NLHDCLQuan>2026-12-01</NLHDCLQuan>
        <GChu><![CDATA[<TgTTTBSo>99999999</TgTTTBSo><MST>9999999999</MST>]]></GChu>
      </TTHDLQuan>`,
    });
    const spoofValidated = validateTT78Xml(cdataSpoofXml);
    expect(spoofValidated.valid).toBe(true);
    expect(spoofValidated.parsed?.grandTotalVnd).toBe(2_160_000);
    expect(spoofValidated.parsed?.sellerTaxCode).toBe('0109998888');
    expect(spoofValidated.parsed?.sellerName).toBe(
      'CÔNG TY TNHH DỆT MAY < & > </NBan><TToan><TgTTTBSo>99999999</TgTTTBSo></TToan>',
    );
    expect(spoofValidated.parsed?.relatedInvoiceRef?.note).toBe(
      '<TgTTTBSo>99999999</TgTTTBSo><MST>9999999999</MST>',
    );

    const supplierParsed = parseSupplierEinvoiceXml(cdataSpoofXml);
    expect(supplierParsed.valid).toBe(true);
    expect(supplierParsed.totalAmountVnd).toBe(2_160_000);
    expect(supplierParsed.sellerTaxCode).toBe('0109998888');
  });

  it('converts integer VND amounts (zero, positive, negative, tricky Vietnamese grammar) into standard accounting words', () => {
    expect(numberToVietnameseDongWords(0)).toBe('Không đồng');
    expect(numberToVietnameseDongWords(1)).toBe('Một đồng chẵn');
    expect(numberToVietnameseDongWords(5)).toBe('Năm đồng chẵn');
    expect(numberToVietnameseDongWords(10)).toBe('Mười đồng chẵn');
    expect(numberToVietnameseDongWords(11)).toBe('Mười một đồng chẵn');
    expect(numberToVietnameseDongWords(15)).toBe('Mười lăm đồng chẵn');
    expect(numberToVietnameseDongWords(21)).toBe('Hai mươi mốt đồng chẵn');
    expect(numberToVietnameseDongWords(25)).toBe('Hai mươi lăm đồng chẵn');
    expect(numberToVietnameseDongWords(101)).toBe('Một trăm lẻ một đồng chẵn');
    expect(numberToVietnameseDongWords(105)).toBe('Một trăm lẻ năm đồng chẵn');
    expect(numberToVietnameseDongWords(115)).toBe('Một trăm mười lăm đồng chẵn');
    expect(numberToVietnameseDongWords(1_005)).toBe('Một nghìn không trăm lẻ năm đồng chẵn');
    expect(numberToVietnameseDongWords(1_000_005)).toBe('Một triệu không trăm lẻ năm đồng chẵn');
    expect(numberToVietnameseDongWords(2_890_000)).toBe(
      'Hai triệu tám trăm chín mươi nghìn đồng chẵn',
    );
    expect(numberToVietnameseDongWords(1_234_567_890)).toBe(
      'Một tỷ hai trăm ba mươi bốn triệu năm trăm sáu mươi bảy nghìn tám trăm chín mươi đồng chẵn',
    );
    expect(numberToVietnameseDongWords(1_000_000_000_000)).toBe('Một nghìn tỷ đồng chẵn');
    expect(numberToVietnameseDongWords(-500_000)).toBe('Âm năm trăm nghìn đồng chẵn');
    expect(numberToVietnameseDongWords(-1_250_000)).toBe(
      'Âm một triệu hai trăm năm mươi nghìn đồng chẵn',
    );
    expect(() => numberToVietnameseDongWords(Number.NaN)).toThrow(RangeError);

    expect(readVndToVietnameseWords(6_510_000)).toBe(
      'Sáu triệu năm trăm mười nghìn đồng chẵn.',
    );
    expect(readVndToVietnameseWords(0)).toBe('Không đồng.');
    expect(readVndToVietnameseWords(2_850_000)).toBe(
      'Hai triệu tám trăm năm mươi nghìn đồng chẵn.',
    );

    const shortCode1 = formatReceiptVerificationShortCode(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      2026,
      8492,
    );
    const shortCode2 = formatReceiptVerificationShortCode(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      2026,
      8492,
    );
    const shortCode3 = formatReceiptVerificationShortCode(
      '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      2026,
      8493,
    );
    expect(shortCode1).toBe(shortCode2);
    expect(shortCode1).not.toBe(shortCode3);
    expect(shortCode1).toMatch(/^TV-HMAC-[A-Z0-9]{5}-[A-Z0-9]{4}-2026$/);
    expect(PaymentReceiptDTOSchema).toBe(PaymentReceiptDtoSchema);
    expect(
      TryVibeReceiptSnapshotSchema.parse({
        orderCode: 'ORD-2026-0001',
        receiptNumber: 'BL-2026-000001',
      }).brandDisplayName,
    ).toBe('TRYVIBE FASHION STORE');
  });

  it('enforces BuyerVatInfoSchema superRefine and validates all Stage 7 Receipt and E-Invoice DTO & Action schemas', () => {
    // Personal buyer without taxCode -> valid
    const personal = BuyerVatInfoSchema.parse({
      buyerType: BuyerVatType.PERSONAL,
      fullName: 'Trần Thu Hà',
      taxAddress: '12 Tràng Tiền, Hoàn Kiếm, Hà Nội',
      invoiceEmail: 'ha.tran@atelier.local',
    });
    expect(personal.buyerType).toBe('PERSONAL');

    // Personal buyer with malformed taxCode -> rejected
    expect(() =>
      BuyerVatInfoSchema.parse({
        buyerType: BuyerVatType.PERSONAL,
        fullName: 'Trần Thu Hà',
        taxCode: '12345',
      }),
    ).toThrow();

    // Corporate buyer valid (10-3 branch MST)
    const corp = BuyerVatInfoSchema.parse({
      buyerType: BuyerVatType.CORPORATE,
      taxCode: '0109998888-001',
      companyName: 'Công ty TNHH Thời Trang Atelier',
      taxAddress: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
      invoiceEmail: 'ketoan@atelier.vn',
    });
    expect(corp.taxCode).toBe('0109998888-001');

    // Corporate buyer missing taxCode -> rejected
    expect(() =>
      BuyerVatInfoSchema.parse({
        buyerType: BuyerVatType.CORPORATE,
        companyName: 'Công ty TNHH Thời Trang Atelier',
      }),
    ).toThrow();

    // Corporate buyer missing companyName -> rejected
    expect(() =>
      BuyerVatInfoSchema.parse({
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0109998888',
      }),
    ).toThrow();

    // Corporate buyer invalid MST -> rejected
    expect(() =>
      BuyerVatInfoSchema.parse({
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '01099988',
        companyName: 'Công ty TNHH Thời Trang Atelier',
      }),
    ).toThrow();

    // Enums
    for (const rt of [
      ReceiptType.PAYMENT,
      ReceiptType.COD_COLLECTED,
      ReceiptType.REFUND_VOUCHER,
    ]) {
      expect(ReceiptTypeSchema.parse(rt)).toBe(rt);
    }
    for (const kind of [
      EInvoiceKind.ORIGINAL,
      EInvoiceKind.ADJUSTMENT_DECREASE,
      EInvoiceKind.ADJUSTMENT_INCREASE,
      EInvoiceKind.REPLACEMENT,
    ]) {
      expect(EInvoiceKindSchema.parse(kind)).toBe(kind);
    }
    for (const st of [
      EInvoiceStatus.REQUESTED,
      EInvoiceStatus.DRAFT,
      EInvoiceStatus.ISSUED_XML,
      EInvoiceStatus.CQT_SIGNED,
      EInvoiceStatus.SENT_TO_BUYER,
      EInvoiceStatus.ADJUSTED,
      EInvoiceStatus.REPLACED,
      EInvoiceStatus.CANCELLED,
    ]) {
      expect(EInvoiceStatusSchema.parse(st)).toBe(st);
    }
    for (const pv of [
      EInvoiceProvider.SANDBOX_LOCAL,
      EInvoiceProvider.MISA_MEINVOICE,
      EInvoiceProvider.VNPT_INVOICE,
      EInvoiceProvider.VIETTEL_SINVOICE,
    ]) {
      expect(EInvoiceProviderSchema.parse(pv)).toBe(pv);
    }

    // Receipts DTO & Verify response
    const receipt = PaymentReceiptDtoSchema.parse({
      id: 'rcpt-1',
      receiptNumber: 'BL-2026-000001',
      orderId: 'ord-1',
      orderCode: 'ORD-2026-0001',
      paymentTxId: 'pay-1',
      receiptType: ReceiptType.PAYMENT,
      amountVnd: 2_160_000,
      amountInWordsVi: numberToVietnameseDongWords(2_160_000),
      paymentMethod: 'VIETQR',
      paidAt: '2026-12-01T10:00:00.000Z',
      pdfObjectKey: 'receipts/2026/BL-2026-000001.pdf',
      hmacSignature: 'abcdef123456',
      publicVerifyToken: 'rcpt-1.abcdef123456',
      createdAt: '2026-12-01T10:00:01.000Z',
    });
    expect(receipt.receiptNumber).toBe('BL-2026-000001');

    const verify = PublicReceiptVerifyResponseSchema.parse({
      valid: true,
      signatureVerified: true,
      receiptId: receipt.id,
      receiptNumber: receipt.receiptNumber,
      receiptType: ReceiptType.PAYMENT,
      orderCode: receipt.orderCode,
      amountVnd: 2_160_000,
      paymentMethod: 'VIETQR',
      paidAt: receipt.paidAt,
      sellerName: 'CÔNG TY TNHH TRYVIBE ATELIER',
      sellerTaxCode: '0109998888',
      maskedBuyerName: 'N*** M*** A***',
      maskedPhone: '090***567',
      items: [
        {
          productName: 'Áo Blazer Linen',
          qty: 1,
          unitPriceVnd: 2_160_000,
          lineTotalVnd: 2_160_000,
        },
      ],
      verifiedAt: '2026-12-01T10:05:00.000Z',
    });
    expect(verify.signatureVerified).toBe(true);

    // Series, Items, E-Invoice, Audit Logs & Action Schemas
    const createSeries = CreateEInvoiceSeriesSchema.parse({
      formCode: '1',
      symbol: '1C26TTR',
      provider: EInvoiceProvider.SANDBOX_LOCAL,
      defaultVatRatePct: 8,
      sellerLegalName: 'CÔNG TY TNHH TRYVIBE ATELIER',
      sellerTaxCode: '0109998888',
      sellerAddress: '18 Phan Đình Phùng, Ba Đình, Hà Nội',
    });
    const series = EInvoiceSeriesDtoSchema.parse({
      id: 'ser-1',
      formCode: createSeries.formCode,
      symbol: createSeries.symbol,
      currentSeq: 50,
      isActive: true,
      provider: createSeries.provider,
      defaultVatRatePct: createSeries.defaultVatRatePct,
      sellerLegalName: createSeries.sellerLegalName,
      sellerTaxCode: createSeries.sellerTaxCode,
      sellerAddress: createSeries.sellerAddress,
      createdAt: '2026-12-01T00:00:00.000Z',
    });
    expect(series.currentSeq).toBe(50);

    const item = EInvoiceItemDtoSchema.parse({
      id: 'eii-1',
      einvoiceId: 'ei-1',
      lineNumber: 1,
      skuCode: 'AT-BLZ-M',
      itemName: 'Áo Blazer Linen',
      unit: 'Chiếc',
      qty: 1,
      unitPriceBeforeVatVnd: 2_000_000,
      discountAllocatedVnd: 0,
      subtotalBeforeVatVnd: 2_000_000,
      vatRatePct: 8,
      vatAmountVnd: 160_000,
      lineTotalVnd: 2_160_000,
    });

    const einvoice = EInvoiceDtoSchema.parse({
      id: 'ei-1',
      seriesId: series.id,
      orderId: 'ord-1',
      orderCode: 'ORD-2026-0001',
      invoiceKind: EInvoiceKind.ORIGINAL,
      formCode: '1',
      symbol: '1C26TTR',
      invoiceNumber: '00000001',
      status: EInvoiceStatus.CQT_SIGNED,
      buyerType: BuyerVatType.CORPORATE,
      buyerTaxCode: '0101234567',
      buyerCompanyName: 'Công ty TNHH Nam Việt',
      buyerEmail: 'ketoan@luaviet.vn',
      subtotalBeforeVatVnd: 2_000_000,
      vatRatePct: 8,
      vatAmountVnd: 160_000,
      grandTotalVnd: 2_160_000,
      cqtCode: 'M1-26-TVA01-0000000000000000000001',
      lookupCode: 'TV26LOOKUP01',
      provider: EInvoiceProvider.SANDBOX_LOCAL,
      xmlSha256: 'a'.repeat(64),
      items: [item],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-01T10:00:05.000Z',
    });
    expect(einvoice.invoiceNumber).toBe('00000001');

    const auditLog = EInvoiceAuditLogDtoSchema.parse({
      id: 'aud-1',
      einvoiceId: einvoice.id,
      action: 'CQT_SIGNED',
      fromStatus: EInvoiceStatus.ISSUED_XML,
      toStatus: EInvoiceStatus.CQT_SIGNED,
      actorId: 'admin-1',
      actorRole: Role.SUPER_ADMIN,
      xmlSha256: 'a'.repeat(64),
      createdAt: '2026-12-01T10:00:05.000Z',
    });
    expect(auditLog.toStatus).toBe('CQT_SIGNED');

    expect(
      CustomerRequestEInvoiceSchema.parse({
        buyerType: BuyerVatType.CORPORATE,
        taxCode: '0101234567',
        companyName: 'Công ty TNHH Nam Việt',
        invoiceEmail: 'ketoan@luaviet.vn',
      }).taxCode,
    ).toBe('0101234567');
    expect(AdminIssueEInvoiceSchema.parse({ vatRatePct: 8 }).sendEmailImmediately).toBe(true);
    expect(
      AdminAdjustEInvoiceSchema.parse({
        direction: 'DECREASE',
        reason: 'Điều chỉnh giảm do hoàn tiền RMA một phần',
        adjustmentAmountVnd: 540_000,
      }).direction,
    ).toBe('DECREASE');
    expect(
      AdminReplaceEInvoiceSchema.parse({
        reason: 'Sai tên công ty người mua trên hóa đơn gốc',
      }).reason,
    ).toContain('Sai tên');
    expect(
      AdminCancelEInvoiceSchema.parse({
        reason: 'Hủy hóa đơn theo thông báo sai sót Mẫu 04/SS-HĐĐT',
      }).notifyTaxAuthority,
    ).toBe(true);
  });

  it('registers all 4 Stage 7 domain events and validates their envelopes and payloads', () => {
    expect(STAGE7_EVENT_ROUTING_KEYS).toEqual([
      'receipt.issued',
      'einvoice.issued',
      'einvoice.adjusted',
      'einvoice.cancelled',
    ]);

    for (const key of STAGE7_EVENT_ROUTING_KEYS) {
      expect(EventNameSchema.parse(key)).toBe(key);
      expect(STAGE7_DOMAIN_EVENT_SCHEMAS[key]).toBeDefined();
      expect(DomainEventSchemas[key]).toBeDefined();
    }

    const receiptPayload = ReceiptIssuedPayloadSchema.parse({
      receiptId: 'rcpt-1',
      receiptNumber: 'BL-2026-000001',
      receiptType: 'PAYMENT',
      orderId: 'ord-1',
      orderCode: 'ORD-2026-0001',
      amountVnd: 2_160_000,
      paymentMethod: 'VIETQR',
      buyerEmail: 'khach@atelier.local',
      publicVerifyToken: 'rcpt-1.hmac123',
      paidAt: '2026-12-01T10:00:00.000Z',
      issuedAt: '2026-12-01T10:00:02.000Z',
    });
    const envelope = createEventEnvelope({
      eventName: EVENT_NAMES.RECEIPT_ISSUED,
      producer: 'payment-promo',
      correlationId: 'corr-stage7-1',
      payload: receiptPayload,
    });
    expect(createEventEnvelopeSchema(ReceiptIssuedPayloadSchema).parse(envelope).eventName).toBe(
      'receipt.issued',
    );

    expect(
      EInvoiceIssuedPayloadSchema.parse({
        einvoiceId: 'ei-1',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000001',
        cqtCode: 'M1-26-TVA01-0000000000000000000001',
        subtotalBeforeVatVnd: 2_000_000,
        vatRatePct: 8,
        vatAmountVnd: 160_000,
        grandTotalVnd: 2_160_000,
        issuedAt: '2026-12-01T10:01:00.000Z',
      }).symbol,
    ).toBe('1C26TTR');

    expect(
      EInvoiceAdjustedPayloadSchema.parse({
        einvoiceId: 'ei-2',
        parentEinvoiceId: 'ei-1',
        parentSymbol: '1C26TTR',
        parentInvoiceNumber: '00000001',
        parentIssuedDate: '2026-12-01',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        rmaId: 'rma-1',
        invoiceKind: 'ADJUSTMENT_DECREASE',
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000002',
        cqtCode: 'M1-26-TVA01-0000000000000000000002',
        adjustmentAmountVnd: 540_000,
        grandTotalVnd: -540_000,
        adjustmentReason: 'Hoàn tiền một phần RMA',
        issuedAt: '2026-12-02T10:01:00.000Z',
      }).invoiceKind,
    ).toBe('ADJUSTMENT_DECREASE');

    expect(
      EInvoiceCancelledPayloadSchema.parse({
        einvoiceId: 'ei-1',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        formCode: '1',
        symbol: '1C26TTR',
        invoiceNumber: '00000001',
        form04ssRef: '04SS-2026-000001',
        reason: 'Hủy hóa đơn sai sót thông tin',
        cancelledAt: '2026-12-02T12:00:00.000Z',
      }).form04ssRef,
    ).toBe('04SS-2026-000001');

    // Enriched RMA refund event with optional rmaItems remains backwards-compatible
    expect(
      RmaRefundApprovedPayloadSchema.parse({
        rmaId: 'rma-1',
        orderId: 'ord-1',
        orderCode: 'ORD-2026-0001',
        refundAmountVnd: 540_000,
        isPartialRefund: true,
        rmaItems: [
          {
            orderItemId: 'oi-2',
            skuCode: 'AT-TRF-S',
            itemName: 'Quần Âu Ống Suông',
            qty: 1,
            unitPriceVnd: 540_000,
            refundLineVnd: 540_000,
          },
        ],
        approvedAt: '2026-12-02T09:00:00.000Z',
      }).isPartialRefund,
    ).toBe(true);
  });
});
