import { foldVietnamese, McpToolName } from '@atelier/contracts';

export const ADMIN_VIETNAM_TIMEZONE = 'Asia/Ho_Chi_Minh' as const;
const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const ADMIN_OUT_OF_SCOPE_GUIDANCE_VI =
  'Chưa tìm thấy dữ liệu hoặc quy trình quản trị khớp yêu cầu. Quản trị viên có thể yêu cầu thống kê doanh thu/biểu đồ P&L, top sản phẩm bán chạy, kiểm tra điểm nghẽn tồn kho/đơn hàng, lập đề xuất nhập hàng, chuyển kho, khuyến mãi xả tồn hoặc duyệt hồ sơ đổi trả.';

export const ADMIN_PENDING_PROPOSAL_SPEECH_FALLBACK_VI =
  'Tôi đã lập thẻ đề xuất chờ phê duyệt bên dưới kèm mô phỏng tác động dự kiến. Mời Quản trị viên kiểm tra thông số và bấm Phê duyệt để hệ thống thực thi.';

export interface NormalizedAdminVietnameseQuery {
  original: string;
  correctedVi: string;
  folded: string;
  tokens: string[];
}

export type AdminTimeGranularity = 'DAY' | 'WEEK' | 'MONTH';

export interface AdminTimeRangeResolution {
  fromIso: string;
  toIso: string;
  dateFromYmd: string;
  dateToYmd: string;
  prevFromIso: string;
  prevToIso: string;
  prevDateFromYmd: string;
  prevDateToYmd: string;
  daysCount: number;
  granularity: AdminTimeGranularity;
  labelVi: string;
  matchedExplicitly: boolean;
  explicit: boolean;
}

export const AdminCopilotIntent = {
  ADMIN_TOP_SELLING_PRODUCTS: 'ADMIN_TOP_SELLING_PRODUCTS',
  ADMIN_REVENUE_PNL_CHART: 'ADMIN_REVENUE_PNL_CHART',
  ADMIN_OPERATIONAL_BOTTLENECKS: 'ADMIN_OPERATIONAL_BOTTLENECKS',
  ADMIN_PROPOSE_RESTOCK_PO: 'ADMIN_PROPOSE_RESTOCK_PO',
  ADMIN_PROPOSE_STOCK_TRANSFER: 'ADMIN_PROPOSE_STOCK_TRANSFER',
  ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE: 'ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE',
  ADMIN_PROPOSE_RMA_OR_REFUND: 'ADMIN_PROPOSE_RMA_OR_REFUND',
  ADMIN_PROPOSE_CATALOG_OR_RAG: 'ADMIN_PROPOSE_CATALOG_OR_RAG',
  NONE: 'NONE',
} as const;

export type AdminCopilotIntent =
  (typeof AdminCopilotIntent)[keyof typeof AdminCopilotIntent];

export type LegacyAdminDraftActionHint =
  | 'PO_DRAFT_ONLY'
  | 'DEMAND_AND_PO_DRAFT'
  | 'CLEARANCE_CAMPAIGN_DRAFT';

export interface AdminCopilotIntentClassification {
  intent: AdminCopilotIntent;
  suggestedToolName: McpToolName | null;
  isLegacyDirectDraftCommand: boolean;
  legacyActionHint: LegacyAdminDraftActionHint | null;
  confidence: number;
  normalizedQuery: NormalizedAdminVietnameseQuery;
  timeRange: AdminTimeRangeResolution;
  matchedSignals: string[];
}

export interface AdminProposalSpeechGuardResult {
  reply: string;
  rewritten: boolean;
  violations: string[];
}

const ADMIN_VI_TYPO_REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  // "sản phẩn" / "san phan" / "sẳn phẩm" / "sẩn phẩm" / "sản phẫm" / "sản phảm" / "san pham" / standalone "sp" -> "sản phẩm"
  [
    /(?<![\p{L}\p{N}_-])(?:sản\s+phẩn|sẳn\s+phẩm|sẩn\s+phẩm|sản\s+phẫm|sản\s+phảm|san\s+phan|san\s+pham|sp)(?![\p{L}\p{N}_-])/giu,
    'sản phẩm',
  ],
  // "bán chay" / "ban chay" / "bán chậy" / "best seller" / "bestseller" -> "bán chạy"
  [
    /(?<![\p{L}\p{N}_-])(?:bán\s+chay|ban\s+chay|bán\s+chậy|best[\s-]*sellers?)(?![\p{L}\p{N}_-])/giu,
    'bán chạy',
  ],
  // "top ban" / "top bán" (when not already followed by chạy/chay) -> "top bán chạy"
  [
    /(?<![\p{L}\p{N}_-])top\s+(?:bán|ban)(?!\s+ch(?:ạy|ay|ậy))(?![\p{L}\p{N}_-])/giu,
    'top bán chạy',
  ],
  // "bieu do" / "biểu đô" / "biểu đò" / "đồ thị" / "do thi" / "chart" -> "biểu đồ"
  [
    /(?<![\p{L}\p{N}_-])(?:bieu\s+do|biểu\s+đô|biểu\s+đò|đồ\s+thị|do\s+thi|charts?)(?![\p{L}\p{N}_-])/giu,
    'biểu đồ',
  ],
  // "doanh số bán" / "doanh số" / "doanh so" / "doanh thuu" -> "doanh thu"
  [
    /(?<![\p{L}\p{N}_-])(?:doanh\s+số(?:\s+bán)?|doanh\s+so(?:\s+ban)?|doanh\s+thuu)(?![\p{L}\p{N}_-])/giu,
    'doanh thu',
  ],
  // "lãi lỗ" / "lai lo" / "lợi nhuận thác" / "p & l" / "pnl" -> "p&l"
  [
    /(?<![\p{L}\p{N}_-])(?:lãi\s+lỗ|lai\s+lo|lợi\s+nhuận\s+thác|loi\s+nhuan\s+thac|p\s*&\s*l|pnl)(?![\p{L}\p{N}_-])/giu,
    'p&l',
  ],
  // "nhập bù" / "nhap bu" / "đặt bù" / "dat bu" -> "nhập hàng"
  [
    /(?<![\p{L}\p{N}_-])(?:nhập\s+bù(?:\s+hàng)?|nhap\s+bu(?:\s+hang)?|đặt\s+bù(?:\s+hàng)?|dat\s+bu(?:\s+hang)?)(?![\p{L}\p{N}_-])/giu,
    'nhập hàng',
  ],
  // "chuyển hàng giữa kho" / "điều chuyển kho" -> "chuyển kho"
  [
    /(?<![\p{L}\p{N}_-])(?:chuyển\s+hàng\s+giữa\s+(?:các\s+)?kho|chuyen\s+hang\s+giua\s+(?:cac\s+)?kho|điều\s+chuyển\s+kho|dieu\s+chuyen\s+kho)(?![\p{L}\p{N}_-])/giu,
    'chuyển kho',
  ],
  // "xả tồn" / "xa ton" -> "xả kho"
  [
    /(?<![\p{L}\p{N}_-])(?:xả\s+tồn(?:\s+kho)?|xa\s+ton(?:\s+kho)?)(?![\p{L}\p{N}_-])/giu,
    'xả kho',
  ],
];

/**
 * Normalizes natural Vietnamese Admin Copilot queries, correcting common
 * typing errors and operational shorthand while preserving SKU/order codes.
 */
export function normalizeAdminVietnameseQuery(
  raw: string,
): NormalizedAdminVietnameseQuery {
  const original = typeof raw === 'string' ? raw : String(raw ?? '');
  let correctedVi = original.normalize('NFC').replace(/\s+/g, ' ').trim();

  for (const [pattern, replacement] of ADMIN_VI_TYPO_REPLACEMENTS) {
    correctedVi = correctedVi.replace(pattern, replacement);
  }
  correctedVi = correctedVi.replace(/\s+/g, ' ').trim();

  const folded = foldVietnamese(correctedVi);
  const tokens = folded.split(/[^a-z0-9&_-]+/).filter(Boolean);

  return {
    original,
    correctedVi,
    folded,
    tokens,
  };
}

interface VnCalendarDate {
  year: number;
  month: number; // 1..12
  day: number; // 1..31
  dayOfWeek: number; // 0 (Sun) .. 6 (Sat)
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function toYmd(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

function formatDmVi(ymd: string): string {
  const [y, m, d] = ymd.split('-');
  return d && m ? `${d}/${m}${y ? `/${y}` : ''}` : ymd;
}

function formatShortDmVi(ymd: string): string {
  const [, m, d] = ymd.split('-');
  return d && m ? `${d}/${m}` : ymd;
}

function getVnCalendarDate(instant: Date): VnCalendarDate {
  const shifted = new Date(instant.getTime() + VN_UTC_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth() + 1,
    day: shifted.getUTCDate(),
    dayOfWeek: shifted.getUTCDay(),
  };
}

function parseYmdToUtcMidnightMs(ymd: string): number {
  const [yStr, mStr, dStr] = ymd.split('-');
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  return Date.UTC(y, m - 1, d);
}

function addDaysYmd(ymd: string, deltaDays: number): string {
  const baseMs = parseYmdToUtcMidnightMs(ymd);
  const next = new Date(baseMs + deltaDays * DAY_MS);
  return toYmd(
    next.getUTCFullYear(),
    next.getUTCMonth() + 1,
    next.getUTCDate(),
  );
}

function daysBetweenInclusive(fromYmd: string, toYmdStr: string): number {
  const diff =
    parseYmdToUtcMidnightMs(toYmdStr) - parseYmdToUtcMidnightMs(fromYmd);
  return Math.max(1, Math.round(diff / DAY_MS) + 1);
}

function daysInMonth(year: number, month1To12: number): number {
  return new Date(Date.UTC(year, month1To12, 0)).getUTCDate();
}

function buildTimeRangeResult(
  dateFromYmd: string,
  dateToYmd: string,
  labelVi: string,
  matchedExplicitly: boolean,
  preferredGranularity?: AdminTimeGranularity,
): AdminTimeRangeResolution {
  const daysCount = daysBetweenInclusive(dateFromYmd, dateToYmd);
  const granularity: AdminTimeGranularity =
    preferredGranularity ??
    (daysCount <= 45 ? 'DAY' : daysCount <= 120 ? 'WEEK' : 'MONTH');

  const prevDateToYmd = addDaysYmd(dateFromYmd, -1);
  const prevDateFromYmd = addDaysYmd(dateFromYmd, -daysCount);

  return {
    fromIso: `${dateFromYmd}T00:00:00.000+07:00`,
    toIso: `${dateToYmd}T23:59:59.999+07:00`,
    dateFromYmd,
    dateToYmd,
    prevFromIso: `${prevDateFromYmd}T00:00:00.000+07:00`,
    prevToIso: `${prevDateToYmd}T23:59:59.999+07:00`,
    prevDateFromYmd,
    prevDateToYmd,
    daysCount,
    granularity,
    labelVi,
    matchedExplicitly,
    explicit: matchedExplicitly,
  };
}

const VN_WORD_NUMBERS: Readonly<Record<string, number>> = {
  mot: 1,
  hai: 2,
  ba: 3,
  bon: 4,
  tu: 4,
  nam: 5,
  sau: 6,
  bay: 7,
  tam: 8,
  chin: 9,
  muoi: 10,
  'muoi bon': 14,
  'hai muoi': 20,
  'ba muoi': 30,
  'sau muoi': 60,
  'chin muoi': 90,
};

function parseValidDmY(
  dayRaw: string,
  monthRaw: string,
  yearRaw: string | undefined,
  fallbackYear: number,
): string | null {
  const d = Number(dayRaw);
  const m = Number(monthRaw);
  let y = yearRaw ? Number(yearRaw) : fallbackYear;
  if (yearRaw && yearRaw.length === 2) {
    y = 2000 + y;
  }
  if (
    !Number.isInteger(d) ||
    !Number.isInteger(m) ||
    !Number.isInteger(y) ||
    m < 1 ||
    m > 12 ||
    y < 2000 ||
    y > 2100
  ) {
    return null;
  }
  const maxD = daysInMonth(y, m);
  if (d < 1 || d > maxD) {
    return null;
  }
  return toYmd(y, m, d);
}

/**
 * Resolves Vietnamese relative and explicit time expressions accurately against
 * the `Asia/Ho_Chi_Minh` (`UTC+07:00`) calendar, independent of server OS timezone.
 */
export function parseAdminTimeRangeVi(
  raw: string,
  now: Date = new Date(),
): AdminTimeRangeResolution {
  const normalized = normalizeAdminVietnameseQuery(raw);
  const folded = normalized.folded;
  const vnToday = getVnCalendarDate(now);
  const todayYmd = toYmd(vnToday.year, vnToday.month, vnToday.day);

  // 1. Explicit ISO date range: YYYY-MM-DD .. YYYY-MM-DD
  const isoRangeMatch =
    /\b(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\s*(?:den|toi|->|–|—|-|\.\.)\s*(20\d{2})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])\b/.exec(
      folded,
    );
  if (isoRangeMatch) {
    const startYmd = parseValidDmY(
      isoRangeMatch[3]!,
      isoRangeMatch[2]!,
      isoRangeMatch[1]!,
      vnToday.year,
    );
    const endYmd = parseValidDmY(
      isoRangeMatch[6]!,
      isoRangeMatch[5]!,
      isoRangeMatch[4]!,
      vnToday.year,
    );
    if (startYmd && endYmd) {
      const [fromYmd, toYmdVal] =
        startYmd <= endYmd ? [startYmd, endYmd] : [endYmd, startYmd];
      return buildTimeRangeResult(
        fromYmd,
        toYmdVal,
        `Từ ${formatDmVi(fromYmd)} đến ${formatDmVi(toYmdVal)}`,
        true,
      );
    }
  }

  // 2. Explicit Vietnamese DD/MM[/YYYY] .. DD/MM[/YYYY] range
  const dmyRangeMatch =
    /(?:\btu(?:\s+ngay)?\s+)?\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\s*(?:den(?:\s+ngay)?|toi(?:\s+ngay)?|->|–|—|-)\s*(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(
      folded,
    );
  if (dmyRangeMatch) {
    const explicitEndYear = dmyRangeMatch[6];
    const inferredEndYear = explicitEndYear
      ? explicitEndYear.length === 2
        ? 2000 + Number(explicitEndYear)
        : Number(explicitEndYear)
      : vnToday.year;
    let startYmd = parseValidDmY(
      dmyRangeMatch[1]!,
      dmyRangeMatch[2]!,
      dmyRangeMatch[3],
      inferredEndYear,
    );
    const endYmd = parseValidDmY(
      dmyRangeMatch[4]!,
      dmyRangeMatch[5]!,
      explicitEndYear,
      vnToday.year,
    );
    if (startYmd && endYmd) {
      if (!dmyRangeMatch[3] && startYmd > endYmd) {
        const prevYearStart = parseValidDmY(
          dmyRangeMatch[1]!,
          dmyRangeMatch[2]!,
          undefined,
          inferredEndYear - 1,
        );
        if (prevYearStart) {
          startYmd = prevYearStart;
        }
      }
      const [fromYmd, toYmdVal] =
        startYmd <= endYmd ? [startYmd, endYmd] : [endYmd, startYmd];
      return buildTimeRangeResult(
        fromYmd,
        toYmdVal,
        `Từ ${formatDmVi(fromYmd)} đến ${formatDmVi(toYmdVal)}`,
        true,
      );
    }
  }

  // 3. "hôm nay"
  if (/\bhom\s+nay\b/.test(folded)) {
    return buildTimeRangeResult(
      todayYmd,
      todayYmd,
      `Hôm nay (${formatDmVi(todayYmd)})`,
      true,
      'DAY',
    );
  }

  // 4. "hôm qua"
  if (/\bhom\s+qua\b/.test(folded)) {
    const yesterdayYmd = addDaysYmd(todayYmd, -1);
    return buildTimeRangeResult(
      yesterdayYmd,
      yesterdayYmd,
      `Hôm qua (${formatDmVi(yesterdayYmd)})`,
      true,
      'DAY',
    );
  }

  // 5. Relative N-day window: "trong N ngày gần đây" / "N ngày qua" / "N ngày gần nhất" / "N ngày vừa qua" / "N ngày vừa rồi"
  const digitDaysMatch =
    /\b(?:trong\s+)?(\d{1,3})\s*ngay\s*(?:gan\s+day|gan\s+nhat|qua|vua\s+qua|vua\s+roi|tro\s+lai\s+day)?\b/.exec(
      folded,
    );
  if (digitDaysMatch) {
    const nDays = Math.max(1, Math.min(366, Number(digitDaysMatch[1])));
    const fromYmd = addDaysYmd(todayYmd, -(nDays - 1));
    return buildTimeRangeResult(
      fromYmd,
      todayYmd,
      `${nDays} ngày gần đây (${formatShortDmVi(fromYmd)} – ${formatShortDmVi(todayYmd)})`,
      true,
      nDays <= 45 ? 'DAY' : nDays <= 120 ? 'WEEK' : 'MONTH',
    );
  }

  const wordDaysMatch =
    /\b(?:trong\s+)?(muoi\s+bon|hai\s+muoi|ba\s+muoi|sau\s+muoi|chin\s+muoi|mot|hai|ba|bon|tu|nam|sau|bay|tam|chin|muoi)\s+ngay\s+(?:gan\s+day|gan\s+nhat|qua|vua\s+qua|vua\s+roi)\b/.exec(
      folded,
    );
  if (wordDaysMatch) {
    const key = wordDaysMatch[1]!.replace(/\s+/g, ' ');
    const nDays = VN_WORD_NUMBERS[key] ?? 7;
    const fromYmd = addDaysYmd(todayYmd, -(nDays - 1));
    return buildTimeRangeResult(
      fromYmd,
      todayYmd,
      `${nDays} ngày gần đây (${formatShortDmVi(fromYmd)} – ${formatShortDmVi(todayYmd)})`,
      true,
      nDays <= 45 ? 'DAY' : 'WEEK',
    );
  }

  // 6. "tuần vừa rồi" / "tuần trước" / "tuần rồi" -> full 7 consecutive days (Mon..Sun of previous calendar week in Asia/Ho_Chi_Minh)
  if (/\btuan\s+(?:vua\s+roi|truoc|roi)\b/.test(folded)) {
    const offsetFromMonday = (vnToday.dayOfWeek + 6) % 7; // Mon=0 .. Sun=6
    const currentWeekMondayYmd = addDaysYmd(todayYmd, -offsetFromMonday);
    const prevWeekMondayYmd = addDaysYmd(currentWeekMondayYmd, -7);
    const prevWeekSundayYmd = addDaysYmd(currentWeekMondayYmd, -1);
    return buildTimeRangeResult(
      prevWeekMondayYmd,
      prevWeekSundayYmd,
      `Tuần vừa rồi (${formatShortDmVi(prevWeekMondayYmd)} – ${formatShortDmVi(prevWeekSundayYmd)})`,
      true,
      'DAY',
    );
  }

  // 7. "tuần qua" / "tuần vừa qua" -> trailing 7 consecutive days ending today in Asia/Ho_Chi_Minh
  if (/\btuan\s+(?:vua\s+qua|qua)\b/.test(folded)) {
    const fromYmd = addDaysYmd(todayYmd, -6);
    return buildTimeRangeResult(
      fromYmd,
      todayYmd,
      `7 ngày vừa qua (${formatShortDmVi(fromYmd)} – ${formatShortDmVi(todayYmd)})`,
      true,
      'DAY',
    );
  }

  // 8. "tuần này" -> Monday of current week through today in Asia/Ho_Chi_Minh
  if (/\btuan\s+nay\b/.test(folded)) {
    const offsetFromMonday = (vnToday.dayOfWeek + 6) % 7;
    const currentWeekMondayYmd = addDaysYmd(todayYmd, -offsetFromMonday);
    return buildTimeRangeResult(
      currentWeekMondayYmd,
      todayYmd,
      `Tuần này (${formatShortDmVi(currentWeekMondayYmd)} – ${formatShortDmVi(todayYmd)})`,
      true,
      'DAY',
    );
  }

  // 9. "tháng trước" / "tháng vừa rồi" / "tháng rồi" / "tháng vừa qua" / "tháng qua"
  if (/\bthang\s+(?:truoc|vua\s+roi|roi|vua\s+qua|qua)\b/.test(folded)) {
    const prevMonth = vnToday.month === 1 ? 12 : vnToday.month - 1;
    const prevYear = vnToday.month === 1 ? vnToday.year - 1 : vnToday.year;
    const lastDay = daysInMonth(prevYear, prevMonth);
    const fromYmd = toYmd(prevYear, prevMonth, 1);
    const toYmdVal = toYmd(prevYear, prevMonth, lastDay);
    return buildTimeRangeResult(
      fromYmd,
      toYmdVal,
      `Tháng trước (${pad2(prevMonth)}/${prevYear})`,
      true,
      'DAY',
    );
  }

  // 10. "tháng này"
  if (/\bthang\s+nay\b/.test(folded)) {
    const fromYmd = toYmd(vnToday.year, vnToday.month, 1);
    return buildTimeRangeResult(
      fromYmd,
      todayYmd,
      `Tháng này (${pad2(vnToday.month)}/${vnToday.year})`,
      true,
      'DAY',
    );
  }

  // 11. "quý trước" / "quý vừa rồi"
  if (/\bquy\s+(?:truoc|vua\s+roi|roi)\b/.test(folded)) {
    const currentQuarter = Math.floor((vnToday.month - 1) / 3) + 1;
    const prevQuarter = currentQuarter === 1 ? 4 : currentQuarter - 1;
    const prevQuarterYear =
      currentQuarter === 1 ? vnToday.year - 1 : vnToday.year;
    const startMonth = (prevQuarter - 1) * 3 + 1;
    const endMonth = startMonth + 2;
    const fromYmd = toYmd(prevQuarterYear, startMonth, 1);
    const toYmdVal = toYmd(
      prevQuarterYear,
      endMonth,
      daysInMonth(prevQuarterYear, endMonth),
    );
    return buildTimeRangeResult(
      fromYmd,
      toYmdVal,
      `Quý trước (Q${prevQuarter}/${prevQuarterYear})`,
      true,
      'WEEK',
    );
  }

  // 12. "quý này"
  if (/\bquy\s+nay\b/.test(folded)) {
    const currentQuarter = Math.floor((vnToday.month - 1) / 3) + 1;
    const startMonth = (currentQuarter - 1) * 3 + 1;
    const fromYmd = toYmd(vnToday.year, startMonth, 1);
    const days = daysBetweenInclusive(fromYmd, todayYmd);
    return buildTimeRangeResult(
      fromYmd,
      todayYmd,
      `Quý này (Q${currentQuarter}/${vnToday.year})`,
      true,
      days > 35 ? 'WEEK' : 'DAY',
    );
  }

  // Default: trailing 7 days in Asia/Ho_Chi_Minh (matchedExplicitly = false)
  const defaultFromYmd = addDaysYmd(todayYmd, -6);
  return buildTimeRangeResult(
    defaultFromYmd,
    todayYmd,
    `7 ngày gần đây (${formatShortDmVi(defaultFromYmd)} – ${formatShortDmVi(todayYmd)})`,
    false,
    'DAY',
  );
}

/**
 * Classifies Admin Copilot prompts into the 3 Read-Only BI intents,
 * 5 Propose-Only HITL governance intents, or `NONE` (preserving legacy
 * `stage9b-nhap-ai-v2.spec.ts` technical draft commands via `isLegacyDirectDraftCommand`).
 */
export function classifyAdminCopilotIntent(
  raw: string,
  context?: Record<string, unknown>,
): AdminCopilotIntentClassification {
  const normalizedQuery = normalizeAdminVietnameseQuery(raw);
  const nowOverride =
    context?.now instanceof Date ? context.now : new Date();
  const timeRange = parseAdminTimeRangeVi(raw, nowOverride);
  const folded = normalizedQuery.folded;
  const rawFolded = foldVietnamese(normalizedQuery.original);

  const buildResult = (
    intent: AdminCopilotIntent,
    suggestedToolName: McpToolName | null,
    confidence: number,
    matchedSignals: string[],
    isLegacyDirectDraftCommand = false,
    legacyActionHint: LegacyAdminDraftActionHint | null = null,
  ): AdminCopilotIntentClassification => ({
    intent,
    suggestedToolName,
    isLegacyDirectDraftCommand,
    legacyActionHint,
    confidence,
    normalizedQuery,
    timeRange,
    matchedSignals,
  });

  // 0. Explicit context.preferredTool override
  const preferredTool =
    typeof context?.preferredTool === 'string'
      ? context.preferredTool.trim().toLowerCase()
      : '';
  if (preferredTool) {
    switch (preferredTool) {
      case McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS:
        return buildResult(
          AdminCopilotIntent.ADMIN_TOP_SELLING_PRODUCTS,
          McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
          1,
          ['preferredTool:admin_get_top_selling_products'],
        );
      case McpToolName.ADMIN_GET_REVENUE_PNL_CHART:
        return buildResult(
          AdminCopilotIntent.ADMIN_REVENUE_PNL_CHART,
          McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
          1,
          ['preferredTool:admin_get_revenue_pnl_chart'],
        );
      case McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST:
        return buildResult(
          AdminCopilotIntent.ADMIN_OPERATIONAL_BOTTLENECKS,
          McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
          1,
          ['preferredTool:admin_get_operational_bottlenecks_digest'],
        );
      case McpToolName.ADMIN_PROPOSE_RESTOCK_PO:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
          McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
          1,
          ['preferredTool:admin_propose_restock_po'],
        );
      case McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_STOCK_TRANSFER,
          McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
          1,
          ['preferredTool:admin_propose_stock_transfer'],
        );
      case McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
          McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
          1,
          ['preferredTool:admin_propose_promotion_or_clearance'],
        );
      case McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_RMA_OR_REFUND,
          McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
          1,
          ['preferredTool:admin_propose_rma_or_refund_resolution'],
        );
      case McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_CATALOG_OR_RAG,
          McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
          1,
          ['preferredTool:admin_propose_catalog_or_rag_governance'],
        );
      case McpToolName.CREATE_PURCHASE_ORDER_DRAFT:
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
          McpToolName.CREATE_PURCHASE_ORDER_DRAFT,
          1,
          ['preferredTool:create_purchase_order_draft'],
          true,
          'PO_DRAFT_ONLY',
        );
      case 'create_clearance_campaign_draft':
      case 'clearance_campaign_draft':
        return buildResult(
          AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
          McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
          1,
          [`preferredTool:${preferredTool}`],
          true,
          'CLEARANCE_CAMPAIGN_DRAFT',
        );
      case McpToolName.VALIDATE_AND_PROCESS_GARMENT_IMAGE:
      case McpToolName.GET_TRYON_DEMAND_SIGNALS:
      case McpToolName.ANALYZE_REFUND_AND_SIZING_ISSUES:
      case McpToolName.CALCULATE_VERIFIED_SIZE:
        return buildResult(AdminCopilotIntent.NONE, null, 1, [
          `preferredTool:${preferredTool}`,
        ]);
      default:
        break;
    }
  }

  // 1. Preserve legacy non-BI/non-HITL-proposal branches (`NONE`)
  if (
    /\b(?:validate_and_process_garment_image|kiem\s+dinh\s+anh|kiem\s+tra\s+anh|tach\s+nen|anh\s+phang|flat[\s-]?lay|768x1024|garment\s+image|anh\s+thu\s+do\s+3:4|chuan\s+hoa\s+anh)\b/.test(
      folded,
    )
  ) {
    return buildResult(AdminCopilotIntent.NONE, null, 0.95, [
      'legacy:garment_image_validation',
    ]);
  }

  if (
    /\b(?:calculate_verified_size|tinh\s+size|tu\s+van\s+size|chon\s+size|goi\s+y\s+size)\b/.test(
      folded,
    )
  ) {
    return buildResult(AdminCopilotIntent.NONE, null, 0.95, [
      'legacy:calculate_verified_size',
    ]);
  }

  // Pure SOP / Policy FAQ questions without an action verb (e.g. "Quy trình NHAP_AI là gì?", "Chính sách đổi trả bao nhiêu ngày?")
  const isPurePolicyFaq =
    /\b(?:chinh\s+sach|quy\s+dinh|quy\s+trinh|huong\s+dan|bao\s+nhieu\s+ngay|la\s+gi)\b/.test(
      folded,
    ) &&
    !/\b(?:lap|tao|de\s+xuat|goi\s+y|bo\s+sung\s+quy\s+tac|them\s+quy\s+tac|cap\s+nhat\s+quy\s+tac|thong\s+ke|xuat\s+bieu\s+do)\b/.test(
      folded,
    );
  if (isPurePolicyFaq) {
    return buildResult(AdminCopilotIntent.NONE, null, 0.9, ['policy_faq_only']);
  }

  // 2. Legacy technical direct-draft commands (`stage9b-nhap-ai-v2.spec.ts` backward compatibility)
  const hasLegacyClearanceToken =
    /\b(?:clearance_odd_size|create_clearance_campaign_draft)\b/.test(
      rawFolded,
    );
  if (hasLegacyClearanceToken) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      0.99,
      ['legacy_direct_draft:clearance_odd_size'],
      true,
      'CLEARANCE_CAMPAIGN_DRAFT',
    );
  }

  const hasLegacyNhapAiToken =
    /\b(?:nhap_ai|create_purchase_order_draft)\b/.test(rawFolded);
  if (hasLegacyNhapAiToken) {
    const mentionsTryOnSignals =
      /\b(?:get_tryon_demand_signals|thu\s+do\s+nhieu|tin\s+hieu\s+thu\s+do|nhu\s+cau\s+thu\s+do|try[\s-]?on\s+demand|demand\s+signal|luot\s+thu\s+do)\b/.test(
        folded,
      );
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
      McpToolName.CREATE_PURCHASE_ORDER_DRAFT,
      0.99,
      ['legacy_direct_draft:nhap_ai'],
      true,
      mentionsTryOnSignals ? 'DEMAND_AND_PO_DRAFT' : 'PO_DRAFT_ONLY',
    );
  }

  // 3. Propose-Only HITL Intents (5 Operational Decision Domains)
  // 3a. Stock Transfer Proposal (`admin_propose_stock_transfer`)
  if (
    /\b(?:admin_propose_stock_transfer|chuyen\s+kho|luan\s+chuyen\s+(?:ton\s+kho|kho|hang)|chuyen\s+ton\s+kho|dieu\s+chuyen\s+ton(?:\s+kho)?|stock[\s_-]?transfer)\b/.test(
      folded,
    ) ||
    (/\b(?:de\s+xuat|lap\s+phieu|tao\s+phieu)\b/.test(folded) &&
      /\b(?:tu\s+kho|sang\s+kho|vao\s+hcm|ra\s+ha\s+noi|wh_hn|wh_hcm)\b/.test(
        folded,
      ))
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_STOCK_TRANSFER,
      McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
      0.94,
      ['hitl:stock_transfer'],
    );
  }

  // 3b. Catalog SKU Visibility / QC Hold or RAG Rule Governance (`admin_propose_catalog_or_rag_governance`)
  if (
    /\b(?:admin_propose_catalog_or_rag_governance|tam\s+an\s+(?:san\s+pham|sku|mau)|an\s+(?:san\s+pham|sku)\s+(?:kiem\s+tra|qc|loi)|khoa\s+sku|tam\s+dung\s+ban|qc\s+hold|(?:de\s+xuat|cap\s+nhat)\s+trang\s+thai\s+(?:san\s+pham|sku)|(?:de\s+xuat\s+)?(?:bo\s+sung|them|cap\s+nhat)\s+(?:quy\s+tac|tai\s+lieu|tri\s+thuc)(?:\s+rag|\s+cam\s+nang)?|quy\s+tac\s+rag|re-?index\s+rag)\b/.test(
      folded,
    ) ||
    (/\b(?:de\s+xuat|tam\s+an)\b/.test(folded) &&
      /\bkiem\s+tra\s+chat\s+luong\b/.test(folded))
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_CATALOG_OR_RAG,
      McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
      0.93,
      ['hitl:catalog_or_rag_governance'],
    );
  }

  // 3c. RMA / Size-Exchange / Exception Refund + E-Invoice 1C26TTR Resolution Proposal (`admin_propose_rma_or_refund_resolution`)
  const isAnalyticalRefundRootCauseOnly =
    /\b(?:analyze_refund_and_sizing_issues|phan\s+tich\s+(?:ty\s+le\s+)?(?:hoan|doi\s+tra|rma|loi\s+form)|ty\s+le\s+doi\s+tra|nguyen\s+nhan\s+doi\s+tra)\b/.test(
      folded,
    ) && !/\b(?:de\s+xuat\s+duyet|de\s+xuat\s+hoan\s+tien|lap\s+de\s+xuat)\b/.test(folded);
  if (isAnalyticalRefundRootCauseOnly) {
    return buildResult(AdminCopilotIntent.NONE, null, 0.92, [
      'legacy:analyze_refund_and_sizing_issues',
    ]);
  }

  if (
    /\b(?:admin_propose_rma_or_refund_resolution|de\s+xuat\s+(?:duyet\s+|xu\s+ly\s+)?(?:doi\s+tra|rma|hoan\s+tien|doi\s+size)|lap\s+de\s+xuat\s+(?:rma|doi\s+tra|hoan\s+tien)|duyet\s+(?:ho\s+so\s+|phieu\s+|yeu\s+cau\s+|don\s+)?(?:doi\s+tra|rma|hoan\s+tien)|hoan\s+tien\s+ngoai\s+le|dieu\s+chinh\s+(?:hoa\s+don|hddt)|1c26ttr)\b/.test(
      folded,
    )
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_RMA_OR_REFUND,
      McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
      0.93,
      ['hitl:rma_or_refund_resolution'],
    );
  }

  // 3d. Promotion Voucher / Flash Sale / Dead-Stock Clearance Proposal (`admin_propose_promotion_or_clearance`)
  if (
    /\b(?:admin_propose_promotion_or_clearance|(?:tao|lap|de\s+xuat|goi\s+y)\s+(?:ma\s+giam\s+gia|voucher|khuyen\s+mai|chuong\s+trinh\s+giam\s+gia|flash\s*sale|chien\s+dich\s+xa)|xa\s+kho|xa\s+hang|khuyen\s+mai\s+xa|giam\s+gia\s+le\s+size|dead[\s_-]?stock|odd[\s_-]?size)\b/.test(
      folded,
    ) ||
    (/\b(?:ma\s+giam\s+gia|giam\s+gia|flash\s*sale|voucher|clearance)\b/.test(
      folded,
    ) &&
      /\b(?:ton\s+lau|ton\s+kho|le\s+size|\d{1,2}\s*%)\b/.test(folded))
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      0.94,
      ['hitl:promotion_or_clearance'],
      false,
      null,
    );
  }

  // 3e. Supplier Purchase Order Replenishment Proposal (`admin_propose_restock_po`)
  if (
    /\b(?:admin_propose_restock_po|lap\s+don\s+nhap|tao\s+don\s+nhap|don\s+nhap\s+hang|de\s+xuat\s+nhap|de\s+xuat\s+dat\s+hang|de\s+xuat\s+po|tao\s+po|lap\s+po|po\s+draft|purchase\s+order|dat\s+nhap|nhap\s+hang|nhap\s+kho|bo\s+sung\s+ton\s+kho|nhap\s+them|restock)\b/.test(
      folded,
    )
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
      McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
      0.94,
      ['hitl:restock_po'],
      false,
      null,
    );
  }

  // 4. Read-Only BI & Operational Digest Intents
  // 4a. Operational Bottlenecks Digest (`admin_get_operational_bottlenecks_digest`)
  if (
    /\b(?:admin_get_operational_bottlenecks_digest|diem\s+nghen|bottlenecks?|tong\s+quan\s+dau\s+ca|bao\s+cao\s+dau\s+ca|ban\s+tin\s+dau\s+ca|don\s+tre\s+sla|tre\s+sla|rma\s+cho\s+duyet|ho\s+so\s+cho\s+duyet|hang\s+sap\s+dut|canh\s+bao\s+van\s+hanh|rui\s+ro\s+van\s+hanh)\b/.test(
      folded,
    )
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_OPERATIONAL_BOTTLENECKS,
      McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
      0.94,
      ['bi:operational_bottlenecks'],
    );
  }

  // 4b. Top-Selling Products Ranking (`admin_get_top_selling_products`)
  if (
    /\b(?:admin_get_top_selling_products|ban\s+chay|top\s+\d*\s*(?:san\s+pham|mau|sku|mat\s+hang|thiet\s+ke)|(?:san\s+pham|mau|sku)\s+(?:nao\s+)?ban\s+tot|xep\s+hang\s+(?:san\s+pham|mau|sku)|san\s+pham\s+chu\s+luc|top\s+sku)\b/.test(
      folded,
    )
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_TOP_SELLING_PRODUCTS,
      McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
      0.96,
      ['bi:top_selling_products'],
    );
  }

  // 4c. Revenue, Moving WAC COGS & Gross Profit Chart (`admin_get_revenue_pnl_chart`)
  if (
    /\b(?:admin_get_revenue_pnl_chart|doanh\s+thu|p&l|lai\s+gop|loi\s+nhuan|thac\s+loi\s+nhuan|waterfall|gmv|bien\s+lai|bien\s+loi\s+nhuan|xuat\s+bieu\s+do|bieu\s+do\s+(?:kinh\s+doanh|tai\s+chinh|ban\s+hang|ket\s+qua))\b/.test(
      folded,
    )
  ) {
    return buildResult(
      AdminCopilotIntent.ADMIN_REVENUE_PNL_CHART,
      McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
      0.95,
      ['bi:revenue_pnl_chart'],
    );
  }

  return buildResult(AdminCopilotIntent.NONE, null, 0, []);
}

const FALSE_EXECUTION_CLAUSE_RULES: ReadonlyArray<{
  code: string;
  pattern: RegExp;
  requiresNoDraftQualifier?: boolean;
}> = [
  {
    code: 'CLAIMED_PO_ALREADY_CREATED',
    pattern:
      /\bda\s+(?:tao|lap|dat|gui|phat\s+hanh|duyet)\s+(?:xong\s+|thanh\s+cong\s+)?(?:don\s+nhap\s+hang|don\s+dat\s+hang|po\b)/,
    requiresNoDraftQualifier: true,
  },
  {
    code: 'CLAIMED_PROMO_ALREADY_ACTIVATED',
    pattern:
      /\b(?:da\s+(?:kich\s+hoat|phat\s+hanh|ap\s+dung)\s+(?:xong\s+|thanh\s+cong\s+)?(?:ma\s+giam\s+gia|voucher|chuong\s+trinh\s+khuyen\s+mai|khuyen\s+mai|flash\s*sale)|(?:ma\s+giam\s+gia|voucher|khuyen\s+mai)\s+da\s+duoc\s+kich\s+hoat)/,
  },
  {
    code: 'CLAIMED_REFUND_OR_RMA_ALREADY_EXECUTED',
    pattern:
      /\b(?:da\s+(?:thuc\s+hien\s+)?hoan\s+tien\s*(?:xong|thanh\s+cong|cho\s+khach)?|da\s+duyet\s+(?:xong\s+|thanh\s+cong\s+)?(?:doi\s+tra|phieu\s+rma|rma|hoan\s+tien)|da\s+phat\s+hanh\s+hoa\s+don\s+dieu\s+chinh)/,
  },
  {
    code: 'CLAIMED_STOCK_TRANSFER_ALREADY_EXECUTED',
    pattern:
      /\bda\s+(?:thuc\s+hien\s+)?(?:chuyen\s+kho|dieu\s+chuyen(?:\s+ton\s+kho|\s+kho)?|xuat\s+kho\s+dieu\s+chuyen)(?:\s+xong|\s+thanh\s+cong|\s+sang|\s+tu)?/,
    requiresNoDraftQualifier: true,
  },
  {
    code: 'CLAIMED_CATALOG_OR_RAG_ALREADY_MUTATED',
    pattern:
      /\bda\s+(?:cap\s+nhat\s+trang\s+thai\s+(?:san\s+pham|sku)|tam\s+an\s+(?:san\s+pham|sku)|an\s+(?:san\s+pham|sku)|khoa\s+sku|ghi\s+quy\s+tac\s+rag|cap\s+nhat\s+quy\s+tac\s+rag)(?:\s+xong|\s+thanh\s+cong|\s+tren\s+he\s+thong)?/,
    requiresNoDraftQualifier: true,
  },
  {
    code: 'CLAIMED_AUTONOMOUS_EXECUTION_COMPLETED',
    pattern:
      /\b(?:da\s+thuc\s+thi\s+(?:xong|thanh\s+cong|hoan\s+tat)|he\s+thong\s+da\s+tu\s+dong\s+(?:thuc\s+thi|duyet|kich\s+hoat|hoan\s+tien|chuyen\s+kho|tao\s+don))/,
  },
];

/**
 * Layer-6 Admin HITL Speech Guard:
 * Ensures that whenever an Admin action card is still `PENDING_ADMIN_APPROVAL`,
 * the assistant never falsely claims the mutation has already been executed in
 * transactional microservices.
 */
export function enforceAdminProposalSpeechGuard(
  reply: string,
  hasPendingAdminApprovalCard: boolean,
): AdminProposalSpeechGuardResult {
  const trimmed = (reply ?? '').trim();
  if (!hasPendingAdminApprovalCard || !trimmed) {
    return {
      reply: trimmed,
      rewritten: false,
      violations: [],
    };
  }

  const foldedNoMd = foldVietnamese(trimmed)
    .replace(/[*#_~`]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const clauses = foldedNoMd.split(/[.!?\n;]+/);
  const violations = new Set<string>();

  const negationOrFutureRe =
    /\b(?:chua|khong|se\s+(?:duoc\s+)?(?:tao|thuc\s+thi|kich\s+hoat|hoan\s+tien|chuyen\s+kho|cap\s+nhat)|sau\s+khi\s+(?:quan\s+tri\s+vien\s+|admin\s+)?(?:phe\s+duyet|duyet|bam))\b/;
  const draftOrProposalQualifierRe =
    /\b(?:de\s+xuat|the\s+de\s+xuat|ban\s+nhap|nhap_ai|cho\s+(?:quan\s+tri\s+vien\s+)?(?:phe\s+duyet|duyet)|bam\s+phe\s+duyet)\b/;

  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause || negationOrFutureRe.test(clause)) {
      continue;
    }
    const hasDraftQualifier = draftOrProposalQualifierRe.test(clause);

    for (const rule of FALSE_EXECUTION_CLAUSE_RULES) {
      if (!rule.pattern.test(clause)) {
        continue;
      }
      if (hasDraftQualifier && rule.requiresNoDraftQualifier) {
        continue;
      }
      if (!hasDraftQualifier) {
        violations.add(rule.code);
      } else if (!rule.requiresNoDraftQualifier) {
        // Even with a draft mention in the same clause, claiming "đã kích hoạt mã giảm giá" or "đã hoàn tiền xong" is contradictory
        violations.add(rule.code);
      }
    }
  }

  if (violations.size > 0) {
    return {
      reply: ADMIN_PENDING_PROPOSAL_SPEECH_FALLBACK_VI,
      rewritten: true,
      violations: Array.from(violations),
    };
  }

  return {
    reply: trimmed,
    rewritten: false,
    violations: [],
  };
}
