import pino, { type DestinationStream, type Logger, type LoggerOptions } from 'pino';

export const REDACTED_VALUE = '[REDACTED]' as const;
export const REDACTED_PHONE_VALUE = '[REDACTED_PHONE]' as const;

export const DEFAULT_REDACT_PATHS: readonly string[] = [
  // Credentials & secrets
  'password',
  '*.password',
  'pass',
  '*.pass',
  'secret',
  '*.secret',
  'totpSecret',
  '*.totpSecret',
  'totp_secret',
  '*.totp_secret',

  // Auth tokens, headers & webhook signatures
  'token',
  '*.token',
  'accessToken',
  '*.accessToken',
  'refreshToken',
  '*.refreshToken',
  'idToken',
  '*.idToken',
  'apiKey',
  '*.apiKey',
  'authorization',
  '*.authorization',
  'headers.authorization',
  'req.headers.authorization',
  'cookie',
  '*.cookie',
  'headers.cookie',
  'req.headers.cookie',
  '["set-cookie"]',
  'headers["set-cookie"]',
  'res.headers["set-cookie"]',
  '["x-webhook-signature"]',
  'headers["x-webhook-signature"]',
  'req.headers["x-webhook-signature"]',
  'signature',
  '*.signature',

  // Customer PII: phone numbers & detailed addresses
  'phone',
  '*.phone',
  'phoneNumber',
  '*.phoneNumber',
  'soDienThoai',
  '*.soDienThoai',
  'customerPhone',
  '*.customerPhone',
  'customer_phone',
  '*.customer_phone',
  'streetLine',
  '*.streetLine',
  'street_line',
  '*.street_line',
  'shippingAddress.streetLine',
  '*.shippingAddress.streetLine',
  'shipping_address_jsonb',
  '*.shipping_address_jsonb',

  // Personal body measurements
  'bodyMeasurements',
  '*.bodyMeasurements',
  'soDoCoThe',
  '*.soDoCoThe',
  'bustCm',
  '*.bustCm',
  'waistCm',
  '*.waistCm',
  'hipCm',
  '*.hipCm',
  'shoulderCm',
  '*.shoulderCm',
  'heightCm',
  '*.heightCm',
  'weightKg',
  '*.weightKg',
  'bust_cm',
  '*.bust_cm',
  'waist_cm',
  '*.waist_cm',
  'hip_cm',
  '*.hip_cm',
  'shoulder_cm',
  '*.shoulder_cm',
  'height_cm',
  '*.height_cm',
  'weight_kg',
  '*.weight_kg',

  // Restricted procurement/finance cost fields
  'cost_price',
  '*.cost_price',
  'costPrice',
  '*.costPrice',
  'costPriceVnd',
  '*.costPriceVnd',
  'cost_price_vnd',
  '*.cost_price_vnd',
  'giaNhap',
  '*.giaNhap',
  'gia_nhap',
  '*.gia_nhap',
  'cogs',
  '*.cogs',
] as const;

const SENSITIVE_KEY_NORMALIZED = new Set<string>([
  'password',
  'pass',
  'secret',
  'totpsecret',
  'token',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'apikey',
  'authorization',
  'cookie',
  'setcookie',
  'xwebhooksignature',
  'signature',
  'phone',
  'phonenumber',
  'sodienthoai',
  'customerphone',
  'streetline',
  'shippingaddressjsonb',
  'bodymeasurements',
  'sodocothe',
  'bustcm',
  'waistcm',
  'hipcm',
  'shouldercm',
  'heightcm',
  'weightkg',
  'costprice',
  'costpricevnd',
  'gianhap',
  'cogs',
  'wacvnd',
  'cogswacvnd',
]);

const NON_SECRET_METADATA_KEY_SUFFIX_RE =
  /(?:count|total|length|len|size|limit|max|min|ttl|ttlsec|ttlseconds|ms|sec|seconds|timestamp|updatedat|createdat|expiresat|rotatedat|version|ver|status|enabled|disabled|configured|valid|verified|required|redacted|masked|pct|rate|persec)$/;

const COMPOSITE_SECRET_KEY_RE =
  /(?:password|passwd|smtppass|dbpass|redispass|mqpass|secret|apikey|privatekey|checksumkey|signingkey|encryptionkey|masterkey|accesstoken|refreshtoken|idtoken|bearertoken|authtoken|csrftoken|apitoken|verifytoken|resettoken|recoverytoken|authorization|cookie|webhooksignature|hmacsignature|recoverycode|otpcode)/;

// Inline Vietnamese phone numbers (03/05/07/08/09 + 8 digits, or +84 + 9 digits)
const VN_PHONE_INLINE_REGEX = /(?<!\d)(?:\+84\d{9}|0[35789]\d{8})(?!\d)/g;
const BEARER_TOKEN_INLINE_REGEX = /\b(Bearer\s+)[A-Za-z0-9\-._~+/]+=*/gi;
const BASIC_AUTH_INLINE_REGEX = /\b(Basic\s+)[A-Za-z0-9+/]{8,}=*/gi;
const CREDENTIALED_URI_INLINE_REGEX =
  /\b((?:postgres(?:ql)?|redis|rediss|amqp|amqps|https?):\/\/(?:[^:\s/@]+)?):([^@\s/]+)@/gi;

function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}

function isSensitiveLogKey(normalizedKey: string, propValue: unknown): boolean {
  if (propValue === null || propValue === undefined || typeof propValue === 'boolean') {
    return false;
  }
  if (SENSITIVE_KEY_NORMALIZED.has(normalizedKey)) {
    return true;
  }
  if (!normalizedKey || NON_SECRET_METADATA_KEY_SUFFIX_RE.test(normalizedKey)) {
    return false;
  }
  return COMPOSITE_SECRET_KEY_RE.test(normalizedKey);
}

function scrubStringPii(input: string): string {
  return input
    .replace(CREDENTIALED_URI_INLINE_REGEX, `$1:${REDACTED_VALUE}@`)
    .replace(VN_PHONE_INLINE_REGEX, REDACTED_PHONE_VALUE)
    .replace(BEARER_TOKEN_INLINE_REGEX, `$1${REDACTED_VALUE}`)
    .replace(BASIC_AUTH_INLINE_REGEX, `$1${REDACTED_VALUE}`);
}

function serializeErrorForLog(err: Error, ancestors: WeakSet<object>): unknown {
  if (ancestors.has(err)) {
    return '[Circular]';
  }
  ancestors.add(err);
  try {
    const errExtra = err as Error & {
      code?: unknown;
      statusCode?: unknown;
      status?: unknown;
      cause?: unknown;
    };
    const serialized: Record<string, unknown> = {
      name: err.name,
      message: scrubStringPii(err.message),
    };
    if (typeof errExtra.code === 'string' || typeof errExtra.code === 'number') {
      serialized.code =
        typeof errExtra.code === 'string' ? scrubStringPii(errExtra.code) : errExtra.code;
    }
    if (typeof errExtra.statusCode === 'number') {
      serialized.statusCode = errExtra.statusCode;
    } else if (typeof errExtra.status === 'number') {
      serialized.status = errExtra.status;
    }
    if (errExtra.cause !== undefined) {
      if (errExtra.cause instanceof Error) {
        if (ancestors.has(errExtra.cause)) {
          serialized.cause = '[Circular]';
        } else {
          const causeExtra = errExtra.cause as Error & { code?: unknown };
          serialized.cause = {
            name: errExtra.cause.name,
            message: scrubStringPii(errExtra.cause.message),
            ...(typeof causeExtra.code === 'string' || typeof causeExtra.code === 'number'
              ? {
                  code:
                    typeof causeExtra.code === 'string'
                      ? scrubStringPii(causeExtra.code)
                      : causeExtra.code,
                }
              : {}),
          };
        }
      } else if (typeof errExtra.cause === 'string') {
        serialized.cause = scrubStringPii(errExtra.cause);
      } else if (typeof errExtra.cause === 'number' || typeof errExtra.cause === 'boolean') {
        serialized.cause = errExtra.cause;
      } else if (errExtra.cause && typeof errExtra.cause === 'object') {
        serialized.cause = redactRecursive(errExtra.cause, ancestors);
      }
    }
    if (err.stack) {
      serialized.stack = scrubStringPii(err.stack);
    }
    return serialized;
  } finally {
    ancestors.delete(err);
  }
}

function redactRecursive(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return scrubStringPii(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (value instanceof Error) {
    return serializeErrorForLog(value, ancestors);
  }
  if (ancestors.has(value)) {
    return '[Circular]';
  }

  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactRecursive(item, ancestors));
    }

    const inputObj = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const [key, propValue] of Object.entries(inputObj)) {
      const normalized = normalizeKey(key);
      if (isSensitiveLogKey(normalized, propValue)) {
        output[key] = REDACTED_VALUE;
      } else {
        output[key] = redactRecursive(propValue, ancestors);
      }
    }
    return output;
  } finally {
    ancestors.delete(value);
  }
}

/**
 * Deterministically redacts credentials, tokens, webhook signatures,
 * Vietnamese phone numbers, detailed street addresses, personal body
 * measurements, and restricted procurement cost fields before logging.
 */
export function redactPiiForLog<T = unknown>(value: T): T {
  return redactRecursive(value, new WeakSet<object>()) as T;
}

export interface CreateLoggerOptions {
  level?: string;
  extraRedactPaths?: string[];
  destination?: DestinationStream;
  pinoOptions?: Omit<LoggerOptions, 'base' | 'level' | 'redact'>;
}

export function createLogger(serviceName: string, options: CreateLoggerOptions = {}): Logger {
  const level = options.level ?? process.env.LOG_LEVEL ?? 'info';
  const extraPaths = options.extraRedactPaths;
  const existingFormatters = options.pinoOptions?.formatters;
  const existingHooks = options.pinoOptions?.hooks;
  const existingSerializers = options.pinoOptions?.serializers;

  const passthroughOrSerializeError = (val: unknown): unknown =>
    val instanceof Error ? serializeErrorForLog(val, new WeakSet<object>()) : val;

  const loggerOptions: LoggerOptions = {
    ...options.pinoOptions,
    level,
    base: {
      service: serviceName,
      env: process.env.NODE_ENV ?? 'development',
    },
    timestamp: pino.stdTimeFunctions.isoTime,
    serializers: {
      err: passthroughOrSerializeError,
      error: passthroughOrSerializeError,
      ...existingSerializers,
    },
    ...(extraPaths && extraPaths.length > 0
      ? {
          redact: {
            paths: extraPaths,
            censor: REDACTED_VALUE,
          },
        }
      : {}),
    formatters: {
      ...existingFormatters,
      log(obj: Record<string, unknown>): Record<string, unknown> {
        const baseFormatted = existingFormatters?.log ? existingFormatters.log(obj) : obj;
        return redactPiiForLog(baseFormatted);
      },
    },
    hooks: {
      ...existingHooks,
      logMethod(inputArgs, method, lvl) {
        // Leave inputArgs[0] object untouched here so formatters.log runs redactPiiForLog strictly ONCE.
        const sanitizedArgs = inputArgs.map((arg, index) => {
          if (typeof arg === 'string') {
            return scrubStringPii(arg);
          }
          if (index === 0) {
            return arg instanceof Error ? { err: serializeErrorForLog(arg, new WeakSet<object>()) } : arg;
          }
          return arg && typeof arg === 'object' ? redactPiiForLog(arg) : arg;
        }) as Parameters<typeof method>;
        if (existingHooks?.logMethod) {
          existingHooks.logMethod.call(this, sanitizedArgs, method, lvl);
          return;
        }
        method.apply(this, sanitizedArgs);
      },
    },
  };

  return options.destination ? pino(loggerOptions, options.destination) : pino(loggerOptions);
}

export type { DestinationStream, Logger };
