import {
  escapeCsvCell,
  triggerBlobDownload,
} from '@/lib/api-client';
import { foldVietnameseAscii } from '@/lib/admin-format';

export interface SupplierProposalColorInput {
  name: string;
  hex?: string;
}

export interface SupplierProposalPriceTierInput {
  minQty: number;
  maxQty?: number | null;
  unitCostVnd: number;
}

export interface SupplierProposalSubmitItem {
  productName: string;
  categoryId?: string;
  categorySlug: string;
  fabricComposition?: string;
  supplierSkuCode?: string;
  proposedUnitCostVnd: number;
  moq: number;
  readyStockQty: number;
  leadTimeDays: number;
  priceTiers: SupplierProposalPriceTierInput[];
  colors: SupplierProposalColorInput[];
  sizes: string[];
  primaryImageUrl?: string;
  supplierNote?: string;
}

export interface SupplierCategoryOption {
  id?: string;
  name: string;
  slug: string;
}

export interface ParsedSupplierCsvRowError {
  rowNumber: number;
  productName: string;
  message: string;
}

export interface ParseSupplierProposalsCsvResult {
  items: SupplierProposalSubmitItem[];
  errors: ParsedSupplierCsvRowError[];
  totalDataRows: number;
}

export const SUPPLIER_CSV_TEMPLATE_HEADERS: readonly string[] = [
  'Tên mẫu sản phẩm *',
  'Nhóm danh mục (tên hoặc mã) *',
  'Mã mẫu tại xưởng',
  'Thành phần chất liệu & định lượng vải',
  'Bảng màu (phân cách bằng dấu |) *',
  'Dải kích cỡ (phân cách bằng dấu |) *',
  'Đơn giá sỉ cơ sở (VND) *',
  'Giá sỉ từ 30 chiếc (VND)',
  'Giá sỉ từ 100 chiếc (VND)',
  'Số lượng tối thiểu MOQ *',
  'Tồn sẵn giao ngay (chiếc)',
  'Thời gian giao hàng (ngày) *',
  'Ghi chú cho bộ phận thu mua',
];

const KNOWN_VI_COLOR_HEX: Record<string, string> = {
  den: '#1C1C1E',
  'den chuan': '#1C1C1E',
  trang: '#F9FAFB',
  'trang kem': '#F6F3EC',
  kem: '#F4EFE6',
  'xanh navy': '#1E293B',
  navy: '#1E293B',
  'be cat': '#D6C5A9',
  be: '#D6C5A9',
  'xam dam': '#4B5563',
  xam: '#6B7280',
  'nau dat': '#6D4C3D',
  nau: '#6D4C3D',
  'xanh reu': '#3F523A',
  'do ruou': '#6B1D2F',
};

export function resolveVietnameseColorHex(colorName: string): string {
  const key = foldVietnameseAscii(colorName).trim().toLowerCase();
  return KNOWN_VI_COLOR_HEX[key] || '#3F3F46';
}

export function buildSupplierProposalPriceTiers(params: {
  moq: number;
  baseUnitCostVnd: number;
  tier30UnitCostVnd?: number | null;
  tier100UnitCostVnd?: number | null;
}): SupplierProposalPriceTierInput[] {
  const baseMin = Math.max(1, Math.round(params.moq || 10));
  const baseCost = Math.round(params.baseUnitCostVnd);
  if (!Number.isFinite(baseCost) || baseCost <= 0) return [];

  const t30 =
    typeof params.tier30UnitCostVnd === 'number' &&
    Number.isFinite(params.tier30UnitCostVnd) &&
    params.tier30UnitCostVnd > 0
      ? Math.round(params.tier30UnitCostVnd)
      : null;
  const t100 =
    typeof params.tier100UnitCostVnd === 'number' &&
    Number.isFinite(params.tier100UnitCostVnd) &&
    params.tier100UnitCostVnd > 0
      ? Math.round(params.tier100UnitCostVnd)
      : null;

  const rawBreakpoints: Array<{ minQty: number; unitCostVnd: number }> = [
    { minQty: baseMin, unitCostVnd: baseCost },
  ];
  if (t30 !== null && 30 > baseMin) {
    rawBreakpoints.push({ minQty: 30, unitCostVnd: t30 });
  }
  if (t100 !== null && 100 > Math.max(baseMin, t30 !== null ? 30 : 0)) {
    rawBreakpoints.push({ minQty: 100, unitCostVnd: t100 });
  }

  rawBreakpoints.sort((a, b) => a.minQty - b.minQty);

  return rawBreakpoints.map((bp, idx) => {
    const next = rawBreakpoints[idx + 1];
    return {
      minQty: bp.minQty,
      maxQty: next ? next.minQty - 1 : null,
      unitCostVnd: bp.unitCostVnd,
    };
  });
}

export function buildSupplierProposalsCsvTemplate(
  categories: readonly SupplierCategoryOption[] = [],
): string {
  const sampleCategory = categories[0]?.slug || 'ao-so-mi';
  const lines = [
    '# HƯỚNG DẪN: Dòng bắt đầu bằng dấu # là dòng giải thích định dạng (tự động bỏ qua khi tải lên). Xóa hoặc thay dòng mẫu bên dưới bằng danh sách mẫu thực tế của xưởng.',
    SUPPLIER_CSV_TEMPLATE_HEADERS.map((h) => escapeCsvCell(h)).join(','),
    [
      '# VÍ DỤ ĐỊNH DẠNG (tự động bỏ qua): Áo Sơ Mi Linen Cổ Tàu',
      sampleCategory,
      'XM-LN-204',
      '100% Linen tưng tự nhiên 185gsm, đã xử lý co rút',
      'Trắng Kem|Be Cát|Xanh Navy',
      'S|M|L|XL',
      310000,
      295000,
      275000,
      10,
      40,
      7,
      'Có sẵn bảng vải mẫu gửi trực tiếp về kho',
    ]
      .map((cell) => escapeCsvCell(cell))
      .join(','),
  ];
  return `\uFEFF${lines.join('\r\n')}`;
}

export function downloadSupplierProposalsCsvTemplate(
  categories: readonly SupplierCategoryOption[] = [],
  supplierCode?: string,
): void {
  const content = buildSupplierProposalsCsvTemplate(categories);
  const safeCode = (supplierCode || 'doi-tac')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-');
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8;' });
  triggerBlobDownload(blob, `tryvibe-mau-chao-hang-${safeCode}.csv`);
}

/**
 * RFC-4180 CSV tokenizer supporting UTF-8 BOM, quoted commas/newlines, and `;` delimiter fallback.
 */
export function splitCsvRecords(rawCsv: string): string[][] {
  const cleaned = rawCsv.replace(/^\uFEFF/, '');
  const firstNonCommentLine =
    cleaned
      .split(/\r?\n/)
      .find((line) => line.trim().length > 0 && !line.trim().startsWith('#')) ??
    '';
  const commaCount = (firstNonCommentLine.match(/,/g) ?? []).length;
  const semiCount = (firstNonCommentLine.match(/;/g) ?? []).length;
  const delimiter = semiCount > commaCount ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && cleaned[i + 1] === '\n') {
        i += 1;
      }
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }

  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

function parsePositiveVnd(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = trimmed.replace(/[.,\s₫đVNDvnd]/g, '');
  if (!/^\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function parseNonNegInt(raw: string, fallback: number): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return fallback;
  const normalized = trimmed.replace(/[.,\s]/g, '');
  if (!/^\d+$/.test(normalized)) return null;
  const parsed = Number(normalized);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

function splitMultiTokenList(raw: string): string[] {
  return Array.from(
    new Set(
      raw
        .split(/[|;/]+/)
        .map((part) => part.trim())
        .filter((part) => part.length > 0),
    ),
  );
}

type CanonicalColumnKey =
  | 'productName'
  | 'category'
  | 'supplierSkuCode'
  | 'fabricComposition'
  | 'colors'
  | 'sizes'
  | 'proposedUnitCostVnd'
  | 'tier30UnitCostVnd'
  | 'tier100UnitCostVnd'
  | 'moq'
  | 'readyStockQty'
  | 'leadTimeDays'
  | 'supplierNote';

function detectColumnKey(header: string, index: number): CanonicalColumnKey | null {
  const h = foldVietnameseAscii(header).toLowerCase().trim();
  if (!h) return null;
  if (h.includes('ten mau') || h.includes('ten san pham') || h === 'productname') {
    return 'productName';
  }
  if (h.includes('danh muc') || h.includes('nhom') || h === 'category' || h === 'categoryslug') {
    return 'category';
  }
  if (h.includes('ma mau') || h.includes('ma xuong') || h.includes('sku')) {
    return 'supplierSkuCode';
  }
  if (h.includes('chat lieu') || h.includes('thanh phan') || h.includes('vai')) {
    return 'fabricComposition';
  }
  if (h.includes('bang mau') || h.includes('mau sac') || h === 'colors' || h === 'mau') {
    return 'colors';
  }
  if (h.includes('kich co') || h.includes('dai size') || h.includes('size')) {
    return 'sizes';
  }
  if (h.includes('30 chiec') || h.includes('tu 30') || h.includes('tier30')) {
    return 'tier30UnitCostVnd';
  }
  if (h.includes('100 chiec') || h.includes('tu 100') || h.includes('tier100')) {
    return 'tier100UnitCostVnd';
  }
  if (h.includes('don gia') || h.includes('gia si') || h.includes('gia de xuat')) {
    return 'proposedUnitCostVnd';
  }
  if (h.includes('moq') || h.includes('toi thieu')) {
    return 'moq';
  }
  if (h.includes('ton san') || h.includes('co san') || h.includes('giao ngay')) {
    return 'readyStockQty';
  }
  if (h.includes('thoi gian') || h.includes('ngay giao') || h.includes('lead')) {
    return 'leadTimeDays';
  }
  if (h.includes('ghi chu') || h === 'note') {
    return 'supplierNote';
  }

  const positional: CanonicalColumnKey[] = [
    'productName',
    'category',
    'supplierSkuCode',
    'fabricComposition',
    'colors',
    'sizes',
    'proposedUnitCostVnd',
    'tier30UnitCostVnd',
    'tier100UnitCostVnd',
    'moq',
    'readyStockQty',
    'leadTimeDays',
    'supplierNote',
  ];
  return positional[index] ?? null;
}

function resolveCategoryMatch(
  rawCategory: string,
  categories: readonly SupplierCategoryOption[],
): { categoryId?: string; categorySlug: string } {
  const cleaned = rawCategory.trim();
  const folded = foldVietnameseAscii(cleaned).toLowerCase();
  const slugified = folded
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  for (const cat of categories) {
    const catSlug = cat.slug.trim().toLowerCase();
    const catNameFolded = foldVietnameseAscii(cat.name).toLowerCase().trim();
    if (
      catSlug === cleaned.toLowerCase() ||
      catSlug === slugified ||
      catNameFolded === folded
    ) {
      return {
        ...(cat.id ? { categoryId: cat.id } : {}),
        categorySlug: cat.slug,
      };
    }
  }

  return {
    categorySlug: slugified || categories[0]?.slug || 'thoi-trang',
  };
}

export function parseSupplierProposalsCsv(
  rawCsv: string,
  categories: readonly SupplierCategoryOption[] = [],
): ParseSupplierProposalsCsvResult {
  const allRows = splitCsvRecords(rawCsv);
  const items: SupplierProposalSubmitItem[] = [];
  const errors: ParsedSupplierCsvRowError[] = [];

  let headerMap: Array<CanonicalColumnKey | null> | null = null;
  let totalDataRows = 0;

  for (let idx = 0; idx < allRows.length; idx += 1) {
    const rawRow = allRows[idx]!;
    const rowNumber = idx + 1;
    const trimmedCells = rawRow.map((cell) =>
      cell.replace(/^'+/, '').trim(),
    );

    if (trimmedCells.every((c) => c.length === 0)) {
      continue;
    }
    const firstCell = trimmedCells[0] ?? '';
    if (firstCell.startsWith('#')) {
      continue;
    }

    if (!headerMap) {
      headerMap = trimmedCells.map((cell, colIdx) =>
        detectColumnKey(cell, colIdx),
      );
      continue;
    }

    totalDataRows += 1;
    const record: Partial<Record<CanonicalColumnKey, string>> = {};
    for (let colIdx = 0; colIdx < trimmedCells.length; colIdx += 1) {
      const key = headerMap[colIdx];
      if (key) {
        record[key] = trimmedCells[colIdx] ?? '';
      }
    }

    const productName = (record.productName ?? '').trim();
    const rowErrors: string[] = [];

    if (productName.length < 2 || productName.length > 200) {
      rowErrors.push('Tên mẫu sản phẩm phải từ 2 đến 200 ký tự.');
    }

    const rawCategory = (record.category ?? '').trim();
    if (!rawCategory && categories.length === 0) {
      rowErrors.push('Thiếu nhóm danh mục sản phẩm.');
    }
    const matchedCategory = resolveCategoryMatch(rawCategory, categories);

    const proposedUnitCostVnd = parsePositiveVnd(
      record.proposedUnitCostVnd ?? '',
    );
    if (!proposedUnitCostVnd) {
      rowErrors.push('Đơn giá sỉ cơ sở (VND) phải là số nguyên dương.');
    }

    const rawTier30 = (record.tier30UnitCostVnd ?? '').trim();
    const tier30 = rawTier30 ? parsePositiveVnd(rawTier30) : null;
    if (rawTier30 && !tier30) {
      rowErrors.push('Giá sỉ từ 30 chiếc không hợp lệ.');
    }

    const rawTier100 = (record.tier100UnitCostVnd ?? '').trim();
    const tier100 = rawTier100 ? parsePositiveVnd(rawTier100) : null;
    if (rawTier100 && !tier100) {
      rowErrors.push('Giá sỉ từ 100 chiếc không hợp lệ.');
    }

    const moq = parseNonNegInt(record.moq ?? '', 10);
    if (moq === null || moq < 1) {
      rowErrors.push('Số lượng đặt tối thiểu (MOQ) phải từ 1 chiếc trở lên.');
    }

    const readyStockQty = parseNonNegInt(record.readyStockQty ?? '', 0);
    if (readyStockQty === null || readyStockQty < 0) {
      rowErrors.push('Tồn sẵn giao ngay phải là số nguyên không âm.');
    }

    const leadTimeDays = parseNonNegInt(record.leadTimeDays ?? '', 7);
    if (leadTimeDays === null || leadTimeDays < 1 || leadTimeDays > 180) {
      rowErrors.push('Thời gian sản xuất & giao hàng phải từ 1 đến 180 ngày.');
    }

    const colorNames = splitMultiTokenList(record.colors ?? '');
    if (colorNames.length < 1 || colorNames.length > 12) {
      rowErrors.push('Bảng màu phải có từ 1 đến 12 màu (phân cách bằng dấu |).');
    }

    const sizes = splitMultiTokenList(record.sizes ?? '').map((s) =>
      s.toUpperCase(),
    );
    if (sizes.length < 1 || sizes.length > 16) {
      rowErrors.push('Dải kích cỡ phải có từ 1 đến 16 cỡ (phân cách bằng dấu |).');
    }

    if (rowErrors.length > 0) {
      errors.push({
        rowNumber,
        productName: productName || `Dòng ${rowNumber}`,
        message: rowErrors.join(' '),
      });
      continue;
    }

    const safeMoq = moq ?? 10;
    const safeCost = proposedUnitCostVnd ?? 1;
    const colors: SupplierProposalColorInput[] = colorNames.map((name) => ({
      name,
      hex: resolveVietnameseColorHex(name),
    }));
    const fabricComposition = (record.fabricComposition ?? '').trim();
    const supplierSkuCode = (record.supplierSkuCode ?? '').trim();
    const supplierNote = (record.supplierNote ?? '').trim();

    items.push({
      productName,
      ...(matchedCategory.categoryId
        ? { categoryId: matchedCategory.categoryId }
        : {}),
      categorySlug: matchedCategory.categorySlug,
      ...(fabricComposition
        ? { fabricComposition: fabricComposition.slice(0, 300) }
        : {}),
      ...(supplierSkuCode
        ? { supplierSkuCode: supplierSkuCode.slice(0, 80) }
        : {}),
      proposedUnitCostVnd: safeCost,
      moq: safeMoq,
      readyStockQty: readyStockQty ?? 0,
      leadTimeDays: leadTimeDays ?? 7,
      priceTiers: buildSupplierProposalPriceTiers({
        moq: safeMoq,
        baseUnitCostVnd: safeCost,
        tier30UnitCostVnd: tier30,
        tier100UnitCostVnd: tier100,
      }),
      colors,
      sizes,
      ...(supplierNote ? { supplierNote: supplierNote.slice(0, 1000) } : {}),
    });
  }

  if (items.length > 50) {
    errors.push({
      rowNumber: allRows.length,
      productName: 'Giới hạn lô CSV',
      message: `Mỗi lần gửi tối đa 50 mẫu (tệp hiện có ${items.length} mẫu hợp lệ). Vui lòng tách thành các tệp nhỏ hơn.`,
    });
    return {
      items: items.slice(0, 50),
      errors,
      totalDataRows,
    };
  }

  return {
    items,
    errors,
    totalDataRows,
  };
}
