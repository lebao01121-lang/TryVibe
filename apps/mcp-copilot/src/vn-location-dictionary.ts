/**
 * Phase 2C — UPG-01 Vietnamese Province/City & District Location Dictionary
 * + Showroom Stock Inquiry Detector for Multi-Turn O2O NLU Carryover.
 *
 * Design invariants:
 * - Zero external dependencies, pure deterministic matching.
 * - Supports accented & unaccented Vietnamese, case-insensitive, Unicode word-boundary safe.
 * - Masks immutable IDs (`ORD-...`, `SKU-...`, `BL-...`, URLs, emails, redacted tokens) before matching.
 * - Guards against Vietnamese homograph & domain false positives:
 *   * `quần 1 cái` (trousers) vs `Quận 1` (District 1)
 *   * `Q1 2026` / `doanh thu Q3` (fiscal quarters) vs `Q1` / `Q3`
 *   * `hóa đơn VAT cho DN` (enterprise invoice) vs `ĐN` / `DN` (Đà Nẵng)
 *   * lowercase `hn` used as "hôm nay" (today) vs `HN` (Hà Nội)
 *   * `phòng thử đồ AI` / `thử đồ ảo` (virtual try-on) vs physical showroom visit
 * - Every district & province entry carries accurate approximate WGS84 centroids
 *   for downstream Haversine Showroom Geo-Fallback (`computeHaversineDistanceKm`).
 */

import { foldVietnamese as foldSimple } from '@atelier/contracts';

export interface VietnamLocationCoords {
  readonly latitude: number;
  readonly longitude: number;
}

export interface VietnamDistrictEntry {
  readonly districtName: string;
  readonly provinceCity: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly aliases: readonly string[];
}

export interface VietnamProvinceEntry {
  readonly provinceCity: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly aliases: readonly string[];
}

export interface ExtractedVietnamLocation {
  readonly districtName: string | null;
  readonly provinceCity: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly matchedAlias: string;
  readonly precision: 'district' | 'province';
}

export const VIETNAM_PROVINCE_DICTIONARY: readonly VietnamProvinceEntry[] = [
  {
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7769,
    longitude: 106.7009,
    aliases: [
      'thành phố hồ chí minh',
      'tp hồ chí minh',
      'tp. hồ chí minh',
      'hồ chí minh',
      'tp hcm',
      'tp. hcm',
      'tphcm',
      'hcm',
      'sài gòn',
      'sg',
    ],
  },
  {
    provinceCity: 'Hà Nội',
    latitude: 21.0285,
    longitude: 105.8542,
    aliases: ['thành phố hà nội', 'tp hà nội', 'tp. hà nội', 'hà nội', 'tphn', 'tp hn', 'hn'],
  },
  {
    provinceCity: 'Đà Nẵng',
    latitude: 16.0544,
    longitude: 108.2022,
    aliases: ['thành phố đà nẵng', 'tp đà nẵng', 'tp. đà nẵng', 'đà nẵng', 'tpđn', 'tpdn', 'đn', 'dn'],
  },
  {
    provinceCity: 'Hải Phòng',
    latitude: 20.8449,
    longitude: 106.6881,
    aliases: ['thành phố hải phòng', 'tp hải phòng', 'tp. hải phòng', 'hải phòng'],
  },
  {
    provinceCity: 'Cần Thơ',
    latitude: 10.0452,
    longitude: 105.7469,
    aliases: ['thành phố cần thơ', 'tp cần thơ', 'tp. cần thơ', 'cần thơ'],
  },
  {
    provinceCity: 'Bình Dương',
    latitude: 10.9804,
    longitude: 106.6519,
    aliases: ['tỉnh bình dương', 'bình dương'],
  },
  {
    provinceCity: 'Đồng Nai',
    latitude: 10.9574,
    longitude: 106.8427,
    aliases: ['tỉnh đồng nai', 'đồng nai'],
  },
];

export const VIETNAM_DISTRICT_DICTIONARY: readonly VietnamDistrictEntry[] = [
  // =========================================================================
  // TP. Hồ Chí Minh
  // =========================================================================
  {
    districtName: 'Thủ Đức',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8494,
    longitude: 106.7537,
    aliases: [
      'thành phố thủ đức',
      'tp thủ đức',
      'tp. thủ đức',
      'quận thủ đức',
      'thủ đức',
      'thảo điền',
      'quận 9',
      'q.9',
      'q 9',
      'q9',
      'quận 2',
      'q.2',
      'q 2',
      'q2',
      'td',
    ],
  },
  {
    districtName: 'Quận 1',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7756,
    longitude: 106.7019,
    aliases: ['quận 1', 'q.1', 'q 1', 'q1'],
  },
  {
    districtName: 'Quận 3',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7844,
    longitude: 106.6844,
    aliases: ['quận 3', 'q.3', 'q 3', 'q3'],
  },
  {
    districtName: 'Quận 4',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7578,
    longitude: 106.7013,
    aliases: ['quận 4', 'q.4', 'q 4', 'q4'],
  },
  {
    districtName: 'Quận 5',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.754,
    longitude: 106.6634,
    aliases: ['quận 5', 'q.5', 'q 5', 'q5'],
  },
  {
    districtName: 'Quận 6',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7481,
    longitude: 106.6352,
    aliases: ['quận 6', 'q.6', 'q 6', 'q6'],
  },
  {
    districtName: 'Quận 7',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.734,
    longitude: 106.7218,
    aliases: ['phú mỹ hưng', 'pmh', 'quận 7', 'q.7', 'q 7', 'q7'],
  },
  {
    districtName: 'Quận 8',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7241,
    longitude: 106.6286,
    aliases: ['quận 8', 'q.8', 'q 8', 'q8'],
  },
  {
    districtName: 'Quận 10',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7745,
    longitude: 106.6679,
    aliases: ['quận 10', 'q.10', 'q 10', 'q10'],
  },
  {
    districtName: 'Quận 11',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7629,
    longitude: 106.6501,
    aliases: ['quận 11', 'q.11', 'q 11', 'q11'],
  },
  {
    districtName: 'Quận 12',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8671,
    longitude: 106.6413,
    aliases: ['quận 12', 'q.12', 'q 12', 'q12'],
  },
  {
    districtName: 'Tân Bình',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8015,
    longitude: 106.6526,
    aliases: ['quận tân bình', 'q. tân bình', 'q tân bình', 'tân bình'],
  },
  {
    districtName: 'Gò Vấp',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8387,
    longitude: 106.6653,
    aliases: ['quận gò vấp', 'q. gò vấp', 'q gò vấp', 'gò vấp'],
  },
  {
    districtName: 'Bình Thạnh',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8106,
    longitude: 106.7091,
    aliases: ['quận bình thạnh', 'q. bình thạnh', 'q bình thạnh', 'bình thạnh'],
  },
  {
    districtName: 'Phú Nhuận',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7992,
    longitude: 106.6803,
    aliases: ['quận phú nhuận', 'q. phú nhuận', 'q phú nhuận', 'phú nhuận'],
  },
  {
    districtName: 'Tân Phú',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7901,
    longitude: 106.6282,
    aliases: ['quận tân phú', 'q. tân phú', 'q tân phú', 'tân phú'],
  },
  {
    districtName: 'Bình Tân',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.7652,
    longitude: 106.6038,
    aliases: ['quận bình tân', 'q. bình tân', 'q bình tân', 'bình tân'],
  },
  {
    districtName: 'Bình Chánh',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.6874,
    longitude: 106.5939,
    aliases: ['huyện bình chánh', 'bình chánh'],
  },
  {
    districtName: 'Nhà Bè',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.6953,
    longitude: 106.7049,
    aliases: ['huyện nhà bè', 'nhà bè'],
  },
  {
    districtName: 'Hóc Môn',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 10.8841,
    longitude: 106.5955,
    aliases: ['huyện hóc môn', 'hóc môn'],
  },
  {
    districtName: 'Củ Chi',
    provinceCity: 'TP. Hồ Chí Minh',
    latitude: 11.0067,
    longitude: 106.5132,
    aliases: ['huyện củ chi', 'củ chi'],
  },

  // =========================================================================
  // Hà Nội
  // =========================================================================
  {
    districtName: 'Hoàn Kiếm',
    provinceCity: 'Hà Nội',
    latitude: 21.0285,
    longitude: 105.8542,
    aliases: ['quận hoàn kiếm', 'q. hoàn kiếm', 'hoàn kiếm'],
  },
  {
    districtName: 'Ba Đình',
    provinceCity: 'Hà Nội',
    latitude: 21.0338,
    longitude: 105.8142,
    aliases: ['quận ba đình', 'q. ba đình', 'ba đình'],
  },
  {
    districtName: 'Đống Đa',
    provinceCity: 'Hà Nội',
    latitude: 21.0181,
    longitude: 105.8299,
    aliases: ['quận đống đa', 'q. đống đa', 'đống đa'],
  },
  {
    districtName: 'Cầu Giấy',
    provinceCity: 'Hà Nội',
    latitude: 21.0362,
    longitude: 105.7906,
    aliases: ['quận cầu giấy', 'q. cầu giấy', 'cầu giấy'],
  },
  {
    districtName: 'Hai Bà Trưng',
    provinceCity: 'Hà Nội',
    latitude: 21.0091,
    longitude: 105.8549,
    aliases: ['quận hai bà trưng', 'q. hai bà trưng', 'hai bà trưng'],
  },
  {
    districtName: 'Thanh Xuân',
    provinceCity: 'Hà Nội',
    latitude: 20.9938,
    longitude: 105.8114,
    aliases: ['quận thanh xuân', 'q. thanh xuân', 'thanh xuân'],
  },
  {
    districtName: 'Tây Hồ',
    provinceCity: 'Hà Nội',
    latitude: 21.0695,
    longitude: 105.8235,
    aliases: ['quận tây hồ', 'q. tây hồ', 'tây hồ'],
  },
  {
    districtName: 'Long Biên',
    provinceCity: 'Hà Nội',
    latitude: 21.0405,
    longitude: 105.8936,
    aliases: ['quận long biên', 'q. long biên', 'long biên'],
  },
  {
    districtName: 'Nam Từ Liêm',
    provinceCity: 'Hà Nội',
    latitude: 21.0173,
    longitude: 105.7647,
    aliases: ['quận nam từ liêm', 'q. nam từ liêm', 'nam từ liêm', 'mỹ đình'],
  },
  {
    districtName: 'Bắc Từ Liêm',
    provinceCity: 'Hà Nội',
    latitude: 21.0715,
    longitude: 105.7629,
    aliases: ['quận bắc từ liêm', 'q. bắc từ liêm', 'bắc từ liêm'],
  },
  {
    districtName: 'Hà Đông',
    provinceCity: 'Hà Nội',
    latitude: 20.9719,
    longitude: 105.7788,
    aliases: ['quận hà đông', 'q. hà đông', 'hà đông'],
  },
  {
    districtName: 'Hoàng Mai',
    provinceCity: 'Hà Nội',
    latitude: 20.9742,
    longitude: 105.8545,
    aliases: ['quận hoàng mai', 'q. hoàng mai', 'hoàng mai'],
  },

  // =========================================================================
  // Đà Nẵng
  // =========================================================================
  {
    districtName: 'Hải Châu',
    provinceCity: 'Đà Nẵng',
    latitude: 16.06,
    longitude: 108.2167,
    aliases: ['quận hải châu', 'q. hải châu', 'hải châu'],
  },
  {
    districtName: 'Sơn Trà',
    provinceCity: 'Đà Nẵng',
    latitude: 16.0862,
    longitude: 108.2485,
    aliases: ['quận sơn trà', 'q. sơn trà', 'sơn trà'],
  },
  {
    districtName: 'Thanh Khê',
    provinceCity: 'Đà Nẵng',
    latitude: 16.0644,
    longitude: 108.1886,
    aliases: ['quận thanh khê', 'q. thanh khê', 'thanh khê'],
  },
  {
    districtName: 'Ngũ Hành Sơn',
    provinceCity: 'Đà Nẵng',
    latitude: 16.0172,
    longitude: 108.2494,
    aliases: ['quận ngũ hành sơn', 'q. ngũ hành sơn', 'ngũ hành sơn'],
  },
  {
    districtName: 'Liên Chiểu',
    provinceCity: 'Đà Nẵng',
    latitude: 16.0772,
    longitude: 108.1449,
    aliases: ['quận liên chiểu', 'q. liên chiểu', 'liên chiểu'],
  },
  {
    districtName: 'Cẩm Lệ',
    provinceCity: 'Đà Nẵng',
    latitude: 16.0174,
    longitude: 108.203,
    aliases: ['quận cẩm lệ', 'q. cẩm lệ', 'cẩm lệ'],
  },

  // =========================================================================
  // Hải Phòng
  // =========================================================================
  {
    districtName: 'Hồng Bàng',
    provinceCity: 'Hải Phòng',
    latitude: 20.8626,
    longitude: 106.6716,
    aliases: ['quận hồng bàng', 'hồng bàng'],
  },
  {
    districtName: 'Ngô Quyền',
    provinceCity: 'Hải Phòng',
    latitude: 20.8546,
    longitude: 106.7019,
    aliases: ['quận ngô quyền', 'ngô quyền'],
  },
  {
    districtName: 'Lê Chân',
    provinceCity: 'Hải Phòng',
    latitude: 20.8465,
    longitude: 106.6788,
    aliases: ['quận lê chân', 'lê chân'],
  },
  {
    districtName: 'Hải An',
    provinceCity: 'Hải Phòng',
    latitude: 20.8318,
    longitude: 106.7376,
    aliases: ['quận hải an', 'hải an'],
  },

  // =========================================================================
  // Cần Thơ
  // =========================================================================
  {
    districtName: 'Ninh Kiều',
    provinceCity: 'Cần Thơ',
    latitude: 10.0342,
    longitude: 105.7876,
    aliases: ['quận ninh kiều', 'ninh kiều'],
  },
  {
    districtName: 'Bình Thủy',
    provinceCity: 'Cần Thơ',
    latitude: 10.0725,
    longitude: 105.7366,
    aliases: ['quận bình thủy', 'bình thủy'],
  },
  {
    districtName: 'Cái Răng',
    provinceCity: 'Cần Thơ',
    latitude: 10.0005,
    longitude: 105.7615,
    aliases: ['quận cái răng', 'cái răng'],
  },

  // =========================================================================
  // Bình Dương
  // =========================================================================
  {
    districtName: 'Dĩ An',
    provinceCity: 'Bình Dương',
    latitude: 10.9068,
    longitude: 106.7694,
    aliases: ['thành phố dĩ an', 'tp dĩ an', 'tp. dĩ an', 'dĩ an'],
  },
  {
    districtName: 'Thuận An',
    provinceCity: 'Bình Dương',
    latitude: 10.9082,
    longitude: 106.7042,
    aliases: ['thành phố thuận an', 'tp thuận an', 'tp. thuận an', 'thuận an'],
  },
  {
    districtName: 'Thủ Dầu Một',
    provinceCity: 'Bình Dương',
    latitude: 10.9804,
    longitude: 106.6519,
    aliases: ['thành phố thủ dầu một', 'tp thủ dầu một', 'tp. thủ dầu một', 'thủ dầu một', 'tdm'],
  },

  // =========================================================================
  // Đồng Nai
  // =========================================================================
  {
    districtName: 'Biên Hòa',
    provinceCity: 'Đồng Nai',
    latitude: 10.9574,
    longitude: 106.8427,
    aliases: ['thành phố biên hòa', 'tp biên hòa', 'tp. biên hòa', 'biên hòa'],
  },
];

interface CompiledAliasRule<TEntry> {
  readonly entry: TEntry;
  readonly foldedAlias: string;
  readonly regex: RegExp;
}

function foldChar1To1(ch: string): string {
  const folded = foldSimple(ch);
  return folded.length === 1 ? folded : ch.toLowerCase().slice(0, 1);
}

function foldString1To1(nfcText: string): string {
  let out = '';
  for (let i = 0; i < nfcText.length; i += 1) {
    out += foldChar1To1(nfcText[i]!);
  }
  return out;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compileAliasRegex(foldedAlias: string): RegExp {
  // Allow flexible whitespace and optional period after `q` or `tp` (e.g. `q.1`, `q. 1`, `tp.hcm`, `tp. hcm`)
  const parts = foldedAlias.split(/\s+/).filter(Boolean);
  const patternBody = parts
    .map((part, idx) => {
      const escaped = escapeRegExp(part);
      if (idx < parts.length - 1 && (part === 'q.' || part === 'tp.')) {
        return `${escaped.slice(0, -2)}\\.\\s*`;
      }
      if (/^(?:q|tp)\./.test(part)) {
        const dotIdx = part.indexOf('.');
        const prefix = escapeRegExp(part.slice(0, dotIdx));
        const suffix = escapeRegExp(part.slice(dotIdx + 1));
        const base = `${prefix}\\.\\s*${suffix}`;
        return idx < parts.length - 1 ? `${base}\\s+` : base;
      }
      if (idx < parts.length - 1) {
        return `${escaped}\\s+`;
      }
      return escaped;
    })
    .join('');

  return new RegExp(`(?<![\\p{L}\\p{N}_-])${patternBody}(?![\\p{L}\\p{N}_-])`, 'gu');
}

function compileDistrictRules(): readonly CompiledAliasRule<VietnamDistrictEntry>[] {
  const rules: CompiledAliasRule<VietnamDistrictEntry>[] = [];
  for (const entry of VIETNAM_DISTRICT_DICTIONARY) {
    for (const rawAlias of entry.aliases) {
      const foldedAlias = foldSimple(rawAlias);
      if (!foldedAlias) {
        continue;
      }
      rules.push({
        entry,
        foldedAlias,
        regex: compileAliasRegex(foldedAlias),
      });
    }
  }
  rules.sort((a, b) => b.foldedAlias.length - a.foldedAlias.length);
  return rules;
}

function compileProvinceRules(): readonly CompiledAliasRule<VietnamProvinceEntry>[] {
  const rules: CompiledAliasRule<VietnamProvinceEntry>[] = [];
  for (const entry of VIETNAM_PROVINCE_DICTIONARY) {
    for (const rawAlias of entry.aliases) {
      const foldedAlias = foldSimple(rawAlias);
      if (!foldedAlias) {
        continue;
      }
      rules.push({
        entry,
        foldedAlias,
        regex: compileAliasRegex(foldedAlias),
      });
    }
  }
  rules.sort((a, b) => b.foldedAlias.length - a.foldedAlias.length);
  return rules;
}

const COMPILED_DISTRICT_RULES = compileDistrictRules();
const COMPILED_PROVINCE_RULES = compileProvinceRules();

const IMMUTABLE_CODE_PATTERNS: readonly RegExp[] = [
  /\[REDACTED_[A-Z0-9_]+\]/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
  /https?:\/\/\S+|\/don-hang\/[A-Za-z0-9_-]+/gi,
  /\b(?:ORD|BL|HD|INV|VAT|TX|AT|TV|SKU|PO|RMA|GHN|GHTK|VTP)-[A-Za-z0-9_-]{2,}\b/gi,
  /\b(?:ORD|BL|TX|GHN|GHTK)\d{4,}\b/gi,
  /\b[A-Za-z]{2,6}-[A-Za-z0-9]{2,}(?:-[A-Za-z0-9]{1,})+\b/g,
];

function maskImmutableCodesPreservingLength(nfcText: string): string {
  let masked = nfcText;
  for (const pattern of IMMUTABLE_CODE_PATTERNS) {
    masked = masked.replace(pattern, (m) => ' '.repeat(m.length));
  }
  return masked;
}

const CLOTHING_AFTER_QUAN_NUMBER_RE =
  /^\s+(?:cai|chiec|bo|set|mau|size|sz|tay|au|jean|jeans|linen|dai|dui|culottes|short|ong|kaki|vai)\b/i;

const FISCAL_QUARTER_AFTER_RE = /^[\s/-]*20\d{2}\b/;
const FISCAL_QUARTER_BEFORE_RE =
  /(?:quy|quarter|fiscal|bao\s+cao|doanh\s+thu|loi\s+nhuan|kpi|tang\s+truong)\s+$/i;

const ENTERPRISE_DN_BEFORE_RE =
  /(?:hoa\s+don|vat|thue|mst|khach\s+hang|cong\s+ty|tai\s+khoan|ma\s+so|xuat\s+cho)\s+(?:cho\s+)?$/i;

const CODE_PREFIX_BEFORE_TD_RE = /(?:size|sz|ma|so|code|sku)\s+$/i;

const LOCATION_CUE_BEFORE_HN_RE =
  /(?:o|tai|khu\s+vuc|chi\s+nhanh|showroom|cua\s+hang|kho|tp\.?|thanh\s+pho|ra|ngoai|ben|toi|den|gan|ve|giao|ship)\s+$/i;

const TODAY_VERB_AFTER_HN_RE =
  /^\s+(?:mo\s+cua|dong\s+cua|lam\s+viec|mac\s+gi|di\s+(?:lam|tiec|choi|dao)|minh\s+(?:dat|mua|qua|ghe)|em\s+(?:dat|mua|qua|ghe)|shop\s+(?:mo|dong|lam|giao|co\s+mo))\b/i;

function isDistrictMatchGuarded(
  foldedAlias: string,
  rawSlice: string,
  beforeFolded: string,
  afterFolded: string,
): boolean {
  // 1. Guard "quần 1 cái" (trousers quantity) vs "Quận 1" (District 1)
  if (/^quan\s+\d+$/.test(foldedAlias)) {
    if (/quần/i.test(rawSlice)) {
      return true;
    }
    if (CLOTHING_AFTER_QUAN_NUMBER_RE.test(afterFolded)) {
      return true;
    }
  }

  // 2. Guard fiscal quarters "Q1 2026", "Q2/2025", "doanh thu Q3"
  if (/^q\.?\s*[1-4]$/.test(foldedAlias)) {
    if (FISCAL_QUARTER_AFTER_RE.test(afterFolded) || FISCAL_QUARTER_BEFORE_RE.test(beforeFolded)) {
      return true;
    }
  }

  // 3. Guard short alias "td" after size/code/SKU indicators
  if (foldedAlias === 'td' && CODE_PREFIX_BEFORE_TD_RE.test(beforeFolded)) {
    return true;
  }

  return false;
}

function isProvinceMatchGuarded(
  foldedAlias: string,
  rawSlice: string,
  beforeFolded: string,
  afterFolded: string,
): boolean {
  // 1. Guard "hóa đơn VAT cho DN" / "khách hàng DN" (doanh nghiệp) vs Đà Nẵng (`ĐN` always passes!)
  if (foldedAlias === 'dn') {
    const hasAccentedD = /[đĐ]/.test(rawSlice);
    if (!hasAccentedD && ENTERPRISE_DN_BEFORE_RE.test(beforeFolded)) {
      return true;
    }
  }

  // 2. Guard lowercase "hn" used as Vietnamese shorthand for "hôm nay" (today)
  if (foldedAlias === 'hn') {
    const isUppercase = rawSlice === 'HN';
    if (!isUppercase && !LOCATION_CUE_BEFORE_HN_RE.test(beforeFolded) && TODAY_VERB_AFTER_HN_RE.test(afterFolded)) {
      return true;
    }
  }

  return false;
}

interface SpanMatch<TEntry> {
  readonly start: number;
  readonly end: number;
  readonly entry: TEntry;
  readonly foldedAlias: string;
}

function findNonOverlappingMatches<TEntry>(
  rules: readonly CompiledAliasRule<TEntry>[],
  cleanRaw: string,
  folded: string,
  isGuarded: (
    foldedAlias: string,
    rawSlice: string,
    beforeFolded: string,
    afterFolded: string,
  ) => boolean,
): SpanMatch<TEntry>[] {
  const candidates: SpanMatch<TEntry>[] = [];

  for (const rule of rules) {
    rule.regex.lastIndex = 0;
    let match: RegExpExecArray | null = rule.regex.exec(folded);
    while (match !== null) {
      const start = match.index;
      const end = start + match[0].length;
      const rawSlice = cleanRaw.slice(start, end);
      const beforeFolded = folded.slice(Math.max(0, start - 32), start);
      const afterFolded = folded.slice(end, Math.min(folded.length, end + 32));

      if (!isGuarded(rule.foldedAlias, rawSlice, beforeFolded, afterFolded)) {
        candidates.push({
          start,
          end,
          entry: rule.entry,
          foldedAlias: rule.foldedAlias,
        });
      }
      match = rule.regex.exec(folded);
    }
  }

  // Prefer longest span first to resolve overlapping aliases cleanly (e.g. "quận 10" vs "quận 1")
  candidates.sort((a, b) => {
    const lenDiff = b.end - b.start - (a.end - a.start);
    if (lenDiff !== 0) {
      return lenDiff;
    }
    return a.start - b.start;
  });

  const accepted: SpanMatch<TEntry>[] = [];
  for (const cand of candidates) {
    const overlaps = accepted.some((acc) => cand.start < acc.end && cand.end > acc.start);
    if (!overlaps) {
      accepted.push(cand);
    }
  }

  // Sort left-to-right so the last-mentioned district/province wins on switch utterances
  accepted.sort((a, b) => a.start - b.start);
  return accepted;
}

/**
 * Extracts a canonical Vietnamese district or province/city (plus WGS84 centroid coordinates)
 * from free-form Vietnamese shopping chat text.
 *
 * Precedence:
 * 1. Specific district match (e.g. `"Cầu Giấy HN"` -> `Cầu Giấy`, `Hà Nội`; `"Q9"` -> `Thủ Đức`, `TP. Hồ Chí Minh`).
 *    When multiple distinct districts appear in one utterance (e.g. `"Thủ Đức hết thì Quận 1 còn không?"`),
 *    selects the last-mentioned target district.
 * 2. Province/city match when no specific district is mentioned (e.g. `"ở Hà Nội"`, `"TPHCM"`, `"Hải Phòng"`).
 * 3. Returns `null` when no valid location is detected or when guarded against false positives.
 */
export function extractVietnamLocationFromText(rawText: string): ExtractedVietnamLocation | null {
  if (!rawText || typeof rawText !== 'string') {
    return null;
  }
  const trimmed = rawText.trim();
  if (!trimmed) {
    return null;
  }

  const nfcRaw = trimmed.normalize('NFC');
  const cleanRaw = maskImmutableCodesPreservingLength(nfcRaw);
  const folded = foldString1To1(cleanRaw);

  const districtMatches = findNonOverlappingMatches(
    COMPILED_DISTRICT_RULES,
    cleanRaw,
    folded,
    isDistrictMatchGuarded,
  );

  if (districtMatches.length > 0) {
    const chosen = districtMatches[districtMatches.length - 1]!;
    return {
      districtName: chosen.entry.districtName,
      provinceCity: chosen.entry.provinceCity,
      latitude: chosen.entry.latitude,
      longitude: chosen.entry.longitude,
      matchedAlias: chosen.foldedAlias,
      precision: 'district',
    };
  }

  const provinceMatches = findNonOverlappingMatches(
    COMPILED_PROVINCE_RULES,
    cleanRaw,
    folded,
    isProvinceMatchGuarded,
  );

  if (provinceMatches.length > 0) {
    const chosen = provinceMatches[provinceMatches.length - 1]!;
    return {
      districtName: null,
      provinceCity: chosen.entry.provinceCity,
      latitude: chosen.entry.latitude,
      longitude: chosen.entry.longitude,
      matchedAlias: chosen.foldedAlias,
      precision: 'province',
    };
  }

  return null;
}

const VIRTUAL_TRYON_GUARD_RE =
  /\b(?:phong\s+thu\s+do(?:\s+(?:ai|ao))?|thu\s+do\s+(?:ai|ao|online|truc\s+tuyen)|virtual\s+try[\s-]?on)\b/i;

const DELIVERY_OR_SHIPPING_FAQ_RE =
  /\b(?:phi\s+(?:giao\s+hang|ship|van\s+chuyen)|giao\s+(?:hoa\s+toc|hang\s+(?:ve|ra|toi|den|mat|bao\s+lau|may\s+ngay))|ship\s+(?:ve|ra|toi|den|hoa\s+toc|bao\s+nhieu|may\s+ngay)|van\s+chuyen\s+(?:ve|ra|mat))\b/i;

const NON_SHOWROOM_DOMAIN_GUARD_RE =
  /\b(?:hoa\s+don|thue|vat|thoi\s+tiet|gia\s+vang|chung\s+khoan|doi\s+tra|hoan\s+tien|bao\s+hanh|giat\s+(?:may|tay|kho)|bao\s+quan)\b/i;

const EXPLICIT_SHOWROOM_STOCK_INQUIRY_RE =
  /\b(?:showroom|chi\s+nhanh|flagship|ghe\s+(?:qua|xem|thu|shop|mua|lay|cua\s+hang|chi\s+nhanh|showroom|ben|truc\s+tiep)|(?:mai|chieu|toi|hom\s+nay|cuoi\s+tuan|lat|ti|dinh|muon|se|sang\s+mai|chieu\s+mai|ngay\s+mai)\s+ghe\b|qua\s+(?:xem|thu(?:\s+do)?|lay|mua|truc\s+tiep|shop|cua\s+hang|chi\s+nhanh|showroom)|(?:den|toi|ra)\s+(?:xem|thu(?:\s+do)?|lay|truc\s+tiep|cua\s+hang|chi\s+nhanh|showroom|shop\s+(?:xem|thu|lay|mua))|(?:xem|thu|mua|lay|nhan)\s+(?:truc\s+tiep|tai\s+(?:cua\s+hang|chi\s+nhanh|showroom|shop)|o\s+(?:cua\s+hang|chi\s+nhanh|showroom))|(?:con\s+(?:hang|size|sz|mau|khong|ko|k)|co\s+(?:hang|san))\s+(?:o|tai)\s+(?:cua\s+hang|chi\s+nhanh|showroom|shop)|(?:o|tai)\s+cua\s+hang\s+(?:con|co)\s+(?:hang|size|sz|mau|san)|cua\s+hang\s+con\s+(?:hang|size|sz|mau)|giu\s+(?:hang|mau|size|sz|do|ho|giup|cho\s+(?:minh|em|chi|anh)|truoc)|dat\s+giu|coc\s+giu|hen\s+(?:ghe|lich\s+thu)|book\s+lich\s+thu|dia\s+chi\s+(?:shop|cua\s+hang|showroom|chi\s+nhanh)|(?:shop|cua\s+hang|showroom)\s+o\s+dau|he\s+thong\s+cua\s+hang|cua\s+hang\s+gan)\b/i;

const LOCATION_PLUS_AVAILABILITY_RE =
  /\b(?:con\s+(?:hang|size|sz|mau|khong|ko|k|hok|ao|dam|vay|quan|blazer|so\s+mi|san\s+pham)|co\s+(?:hang|san|size|sz|mau)|co\s+(?:khong|ko|k|hok)\b)\b/i;

/**
 * Detects whether a Vietnamese customer utterance is asking about physical Showroom /
 * branch stock availability, in-person visit/try-on, or in-store reservation ("giữ hàng").
 *
 * Explicitly avoids false positives on Virtual Try-On (`phòng thử đồ AI`) and
 * shipping/delivery fee queries (`giao hỏa tốc về Quận 1 phí bao nhiêu`).
 */
export function isShowroomStockInquiryText(rawText: string): boolean {
  if (!rawText || typeof rawText !== 'string') {
    return false;
  }
  const folded = foldSimple(rawText);
  if (!folded) {
    return false;
  }

  // Guard: Virtual Try-On privacy / AI fitting room queries are NOT physical showroom checks
  if (
    VIRTUAL_TRYON_GUARD_RE.test(folded) &&
    !/\b(?:showroom|chi\s+nhanh|ghe\s+(?:qua|xem|thu)|giu\s+hang)\b/i.test(folded)
  ) {
    return false;
  }

  if (EXPLICIT_SHOWROOM_STOCK_INQUIRY_RE.test(folded)) {
    return true;
  }

  // Location + explicit stock availability check without delivery/shipping/non-showroom wording
  // e.g. "Ở Thủ Đức còn hàng không?", "Vậy Quận 1 còn không?", "Q9 còn size M ko?"
  if (
    !DELIVERY_OR_SHIPPING_FAQ_RE.test(folded) &&
    !NON_SHOWROOM_DOMAIN_GUARD_RE.test(folded) &&
    LOCATION_PLUS_AVAILABILITY_RE.test(folded) &&
    extractVietnamLocationFromText(rawText) !== null
  ) {
    return true;
  }

  return false;
}
