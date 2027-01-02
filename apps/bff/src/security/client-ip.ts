export {
  extractTrustedClientIp,
  isIpInCidr,
  isIpInTrustedProxies,
  normalizeIpAddress,
  parseTrustProxyCidrs,
  type ClientIpRequestLike,
} from '@atelier/contracts';

export interface LoadTestBypassConfigLike {
  nodeEnv: string;
  appEnv?: string;
  allowLoadTestBypass?: boolean;
}

/**
 * Rate-limit `x-load-test-bypass: 1` is ONLY honored when `NODE_ENV === 'test'`
 * or when `ALLOW_LOAD_TEST_BYPASS=true` is explicitly configured in a non-production environment.
 */
export function isLoadTestBypassAllowed(config: LoadTestBypassConfigLike): boolean {
  const env = (config.nodeEnv || '').trim().toLowerCase();
  const isProd =
    env === 'production' ||
    (config.appEnv ?? '').trim().toLowerCase() === 'production' ||
    (process.env.APP_ENV ?? '').trim().toLowerCase() === 'production';
  if (isProd) {
    return false;
  }
  if (env === 'test') {
    return true;
  }
  if (config.allowLoadTestBypass === true) {
    return true;
  }
  return (process.env.ALLOW_LOAD_TEST_BYPASS ?? '').trim().toLowerCase() === 'true';
}
