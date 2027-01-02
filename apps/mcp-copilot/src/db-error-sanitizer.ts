import { isPgliteMissingRelfilenodeError } from '@atelier/ai-harness';

const PGLITE_CORRUPTION_RE =
  /could not open file\s+"?(?:base|global|pg_tblspc|pg_wal|pg_xact|pg_multixact|pg_subtrans|pg_clog)\/|relfilenode|invalid page in block|unexpected data beyond eof|index\s+"[^"]+"\s+contains unexpected|corrupted page/i;

const RAW_SQL_OR_PGLITE_INTERNAL_RE =
  /could not open file\s+"?(?:base|global|pg_tblspc|pg_wal|pg_xact)\/|base\/\d+\/\d+|relfilenode|pg_catalog|\bPGlite\b|relation\s+"[^"]+"\s+does not exist|column\s+"[^"]+"\s+of relation|syntax error at or near|invalid input syntax for type|duplicate key value violates unique constraint|violates foreign key constraint/i;

export const SAFE_CHATBOT_DB_RECOVERY_MESSAGE_VI =
  'Hệ thống cơ sở dữ liệu trợ lý TryVibe AI đang tự động đồng bộ lại. Quý khách vui lòng thử lại sau ít giây ạ.';

export function extractErrorText(err: unknown): string {
  if (err instanceof Error) {
    const causeMsg =
      err.cause instanceof Error
        ? ` ${err.cause.message}`
        : typeof err.cause === 'string'
          ? ` ${err.cause}`
          : '';
    return `${err.message}${causeMsg}`;
  }
  return String(err ?? '');
}

export function isPgliteOrPostgresCorruptionError(err: unknown): boolean {
  if (isPgliteMissingRelfilenodeError(err)) {
    return true;
  }
  const text = extractErrorText(err);
  if (!text) return false;
  return PGLITE_CORRUPTION_RE.test(text);
}

export function isRawSqlOrPgliteInternalError(err: unknown): boolean {
  if (isPgliteMissingRelfilenodeError(err)) {
    return true;
  }
  const text = extractErrorText(err);
  if (!text) return false;
  return (
    PGLITE_CORRUPTION_RE.test(text) || RAW_SQL_OR_PGLITE_INTERNAL_RE.test(text)
  );
}

export function sanitizeDbErrorForHttp(err: unknown): {
  isCorruption: boolean;
  isInternalDbError: boolean;
  statusCode: 500 | 503;
  safeMessage: string;
} {
  const isCorruption = isPgliteOrPostgresCorruptionError(err);
  const isInternalDbError = isCorruption || isRawSqlOrPgliteInternalError(err);

  if (isInternalDbError) {
    return {
      isCorruption,
      isInternalDbError: true,
      statusCode: 503,
      safeMessage: SAFE_CHATBOT_DB_RECOVERY_MESSAGE_VI,
    };
  }

  return {
    isCorruption: false,
    isInternalDbError: false,
    statusCode: 500,
    safeMessage:
      err instanceof Error && err.message.trim()
        ? err.message
        : 'Internal server error',
  };
}
