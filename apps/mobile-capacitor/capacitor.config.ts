import type { CapacitorConfig } from '@capacitor/cli';

export const PRODUCTION_DEFAULT_URL = 'https://tryvibe.vn';

export const PRODUCTION_ALLOW_NAVIGATION = ['tryvibe.vn', 'www.tryvibe.vn'] as const;

export const DEFAULT_ALLOW_NAVIGATION = [
  'localhost',
  '127.0.0.1',
  '10.0.2.2',
  'tryvibe.vn',
  'www.tryvibe.vn',
] as const;

export interface BuildServerConfigOptions {
  isProduction?: boolean;
}

function isPrivateIpv4(host: string): boolean {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) {
    return false;
  }
  const octets = match.slice(1).map((part) => Number(part));
  if (octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
    return true;
  }
  const [a, b] = octets;
  if (a === 0 || a === 10 || a === 127) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return true;
  }
  if (a === 169 && b === 254) {
    return true;
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return true;
  }
  return false;
}

export function isLocalOrPrivateHost(rawHostname: string): boolean {
  const normalized = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');

  if (!normalized) {
    return true;
  }

  if (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal')
  ) {
    return true;
  }

  if (normalized.includes(':')) {
    if (
      normalized === '::1' ||
      normalized === '::' ||
      normalized === '0:0:0:0:0:0:0:1' ||
      normalized.startsWith('fe80:') ||
      /^f[cd][0-9a-f]{0,2}:/i.test(normalized)
    ) {
      return true;
    }

    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice('::ffff:'.length);
      if (isPrivateIpv4(mapped)) {
        return true;
      }
      const hexMatch = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
      if (hexMatch) {
        const hi = parseInt(hexMatch[1], 16);
        const lo = parseInt(hexMatch[2], 16);
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateIpv4(ipv4);
      }
    }
  }

  return isPrivateIpv4(normalized);
}

export function isTrustedProductionHost(rawHostname: string): boolean {
  const normalized = rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  return normalized === 'tryvibe.vn' || normalized.endsWith('.tryvibe.vn');
}

export function buildServerConfig(
  rawUrl?: string,
  options?: BuildServerConfigOptions,
): NonNullable<CapacitorConfig['server']> {
  const isProduction =
    options?.isProduction ??
    (process.env.CAPACITOR_ENV === 'production' || process.env.NODE_ENV === 'production');

  const trimmed = (rawUrl ?? '').trim().replace(/\/+$/, '');

  if (isProduction) {
    const effectiveUrl = trimmed || PRODUCTION_DEFAULT_URL;
    let parsed: URL;
    try {
      parsed = new URL(effectiveUrl);
    } catch {
      throw new Error(`Invalid production CAPACITOR_SERVER_URL: ${effectiveUrl}`);
    }

    if (parsed.username || parsed.password) {
      throw new Error('Production CAPACITOR_SERVER_URL must not contain embedded credentials');
    }

    if (parsed.protocol !== 'https:') {
      throw new Error(
        `Production CAPACITOR_SERVER_URL must use https: protocol (received "${parsed.protocol}")`,
      );
    }

    if (isLocalOrPrivateHost(parsed.hostname)) {
      throw new Error(
        `Production CAPACITOR_SERVER_URL cannot target localhost or private LAN host ("${parsed.hostname}")`,
      );
    }

    if (!isTrustedProductionHost(parsed.hostname) || (parsed.port !== '' && parsed.port !== '443')) {
      throw new Error(
        `Production CAPACITOR_SERVER_URL must target tryvibe.vn or *.tryvibe.vn on port 443 (received "${parsed.host}")`,
      );
    }

    const host = parsed.hostname.toLowerCase();
    const allowNavigation = (PRODUCTION_ALLOW_NAVIGATION as readonly string[]).includes(host)
      ? [...PRODUCTION_ALLOW_NAVIGATION]
      : [...PRODUCTION_ALLOW_NAVIGATION, host];

    return {
      url: effectiveUrl,
      cleartext: false,
      androidScheme: 'https',
      iosScheme: 'capacitor',
      allowNavigation,
    };
  }

  if (!trimmed) {
    return {
      androidScheme: 'https',
      iosScheme: 'capacitor',
      allowNavigation: [...DEFAULT_ALLOW_NAVIGATION],
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid CAPACITOR_SERVER_URL: ${trimmed}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported CAPACITOR_SERVER_URL protocol: ${parsed.protocol}`);
  }

  if (parsed.username || parsed.password) {
    throw new Error('CAPACITOR_SERVER_URL must not contain embedded credentials');
  }

  const host = parsed.hostname.toLowerCase();
  const alreadyAllowed = (DEFAULT_ALLOW_NAVIGATION as readonly string[]).includes(host);

  return {
    url: trimmed,
    cleartext: parsed.protocol === 'http:',
    androidScheme: 'https',
    iosScheme: 'capacitor',
    allowNavigation: alreadyAllowed
      ? [...DEFAULT_ALLOW_NAVIGATION]
      : [...DEFAULT_ALLOW_NAVIGATION, host],
  };
}

const isProductionEnv =
  process.env.CAPACITOR_ENV === 'production' || process.env.NODE_ENV === 'production';

const config: CapacitorConfig = {
  appId: 'vn.tryvibe.atelier',
  appName: 'TryVibe Fashion Store',
  webDir: 'www',
  server: buildServerConfig(process.env.CAPACITOR_SERVER_URL, {
    isProduction: isProductionEnv,
  }),
  android: {
    allowMixedContent: false,
    webContentsDebuggingEnabled: !isProductionEnv,
  },
  plugins: {
    SplashScreen: {
      backgroundColor: '#1C1410',
      launchAutoHide: true,
      launchShowDuration: 1200,
    },
    StatusBar: {
      style: 'DARK',
      backgroundColor: '#1C1410',
    },
    PushNotifications: {
      presentationOptions: ['badge', 'sound', 'alert'],
    },
  },
};

export default config;
