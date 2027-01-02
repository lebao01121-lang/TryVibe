export type RuntimePlatform = 'web' | 'ios' | 'android';

export type AtelierHapticStyle = 'light' | 'medium' | 'selection';

export type ShareAtelierOutcome =
  | 'native'
  | 'web-share'
  | 'clipboard'
  | 'unsupported';

export interface ShareAtelierPayload {
  title: string;
  text: string;
  url: string;
}

export interface NativeCapturedPhoto {
  dataUrl: string;
  format: string;
}

export interface CapacitorPluginListenerHandle {
  remove: () => void | Promise<void>;
}

interface CapacitorAppUrlOpenEvent {
  url?: string;
}

interface CapacitorAppPlugin {
  addListener?: (
    eventName: 'appUrlOpen',
    listenerFunc: (event: CapacitorAppUrlOpenEvent) => void,
  ) => Promise<CapacitorPluginListenerHandle> | CapacitorPluginListenerHandle;
  getLaunchUrl?: () => Promise<{ url?: string } | null | undefined>;
}

interface CapacitorHapticsPlugin {
  impact?: (options: { style: 'LIGHT' | 'MEDIUM' | 'HEAVY' }) => Promise<void>;
  selectionChanged?: () => Promise<void>;
}

interface CapacitorSharePlugin {
  share?: (options: {
    title?: string;
    text?: string;
    url?: string;
    dialogTitle?: string;
  }) => Promise<unknown>;
}

interface CapacitorCameraPlugin {
  getPhoto?: (options: {
    quality?: number;
    allowEditing?: boolean;
    resultType?: 'dataUrl' | 'base64' | 'uri';
    source?: 'PROMPT' | 'CAMERA' | 'PHOTOS';
    correctOrientation?: boolean;
  }) => Promise<{
    dataUrl?: string;
    base64String?: string;
    format?: string;
  }>;
}

export interface CapacitorRuntimeGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    App?: CapacitorAppPlugin;
    Haptics?: CapacitorHapticsPlugin;
    Share?: CapacitorSharePlugin;
    Camera?: CapacitorCameraPlugin;
    [pluginName: string]: unknown;
  };
}

interface RuntimeWindowLike {
  Capacitor?: CapacitorRuntimeGlobal;
  location?: {
    origin?: string;
  };
  navigator?: Partial<Navigator>;
}

const MAX_DEEP_LINK_LENGTH = 2048;

const TRUSTED_DEEP_LINK_HOSTNAMES = new Set([
  'localhost',
  '127.0.0.1',
  'tryvibe.vn',
  'www.tryvibe.vn',
]);

const ALLOWED_WEB_PROTOCOLS = new Set([
  'https:',
  'http:',
  'capacitor:',
  'ionic:',
]);

export const ALLOWED_STOREFRONT_ROUTE_ROOTS: ReadonlySet<string> = new Set([
  '',
  'phoi-do',
  'san-pham',
  'don-hang',
  'tra-cuu-don-hang',
  'thu-do-ai',
  'bo-suu-tap',
  'cam-hung',
  'thuong-hieu',
  'khuyen-mai',
  'gio-hang',
  'thanh-toan',
  'tai-khoan',
  'bien-lai',
  'dang-nhap',
  'dang-ky',
  'quen-mat-khau',
  'dat-lai-mat-khau',
  'offline',
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasRawTraversalSegment(rawUrl: string): boolean {
  const withoutHash = rawUrl.split('#', 1)[0] ?? '';
  const withoutQuery = withoutHash.split('?', 1)[0] ?? '';
  const schemeIdx = withoutQuery.indexOf('://');
  const afterScheme =
    schemeIdx >= 0 ? withoutQuery.slice(schemeIdx + 3) : withoutQuery;
  const slashIdx = afterScheme.indexOf('/');
  if (slashIdx < 0) {
    return false;
  }
  const rawPath = afterScheme.slice(slashIdx);
  if (rawPath.includes('//') || rawPath.includes('\\')) {
    return true;
  }

  let decodedPath = rawPath;
  try {
    decodedPath = decodeURIComponent(rawPath);
  } catch {
    return true;
  }

  if (decodedPath.includes('//') || decodedPath.includes('\\')) {
    return true;
  }

  for (const segment of decodedPath.split('/')) {
    if (segment === '.' || segment === '..') {
      return true;
    }
  }

  return false;
}

function getRuntimeWindow(): RuntimeWindowLike | null {
  const host = globalThis as { window?: RuntimeWindowLike };
  return host.window ?? null;
}

function getCapacitorGlobal(): CapacitorRuntimeGlobal | null {
  return getRuntimeWindow()?.Capacitor ?? null;
}

function getRuntimeNavigator(): Partial<Navigator> | null {
  const winNav = getRuntimeWindow()?.navigator;
  if (winNav) {
    return winNav;
  }
  const host = globalThis as { navigator?: Partial<Navigator> };
  return host.navigator ?? null;
}

function hasUnsafePathSequence(pathname: string): boolean {
  if (!pathname.startsWith('/') || pathname.startsWith('//')) {
    return true;
  }
  if (pathname.includes('\\') || hasControlChar(pathname)) {
    return true;
  }

  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return true;
  }

  if (
    decoded.includes('\\') ||
    decoded.includes('//') ||
    hasControlChar(decoded)
  ) {
    return true;
  }

  const segments = decoded.split('/').filter(Boolean);
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return true;
    }
  }

  return false;
}

function isAllowedStorefrontRoute(pathname: string): boolean {
  if (hasUnsafePathSequence(pathname)) {
    return false;
  }

  const segments = pathname.split('/').filter(Boolean);
  const root = segments[0]?.toLowerCase() ?? '';
  if (!ALLOWED_STOREFRONT_ROUTE_ROOTS.has(root)) {
    return false;
  }

  return true;
}

function finalizeStorefrontDeepLinkTarget(
  normalizedPath: string,
  search: string,
  hash: string,
): string {
  // Legacy bare `/don-hang` maps directly to `/tai-khoan?tab=orders`
  // while preserving `/don-hang/:orderCode` order detail deep links.
  if (normalizedPath.toLowerCase() === '/don-hang') {
    const merged = new URLSearchParams(search);
    if (!merged.has('tab')) {
      merged.set('tab', 'orders');
    }
    const qs = merged.toString();
    return `/tai-khoan${qs ? `?${qs}` : '?tab=orders'}${hash}`;
  }

  return `${normalizedPath}${search}${hash}`;
}

function isTrustedOriginUrl(parsed: URL): boolean {
  if (!ALLOWED_WEB_PROTOCOLS.has(parsed.protocol)) {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  if (TRUSTED_DEEP_LINK_HOSTNAMES.has(host)) {
    return true;
  }

  const currentOrigin = getRuntimeWindow()?.location?.origin;
  if (currentOrigin && currentOrigin !== 'null') {
    try {
      const active = new URL(currentOrigin);
      if (
        ALLOWED_WEB_PROTOCOLS.has(active.protocol) &&
        parsed.origin === active.origin
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }

  return false;
}

export function isNativeCapacitorApp(): boolean {
  const cap = getCapacitorGlobal();
  if (!cap) {
    return false;
  }

  if (typeof cap.isNativePlatform === 'function') {
    try {
      return Boolean(cap.isNativePlatform());
    } catch {
      return false;
    }
  }

  if (typeof cap.getPlatform === 'function') {
    try {
      const platform = cap.getPlatform().toLowerCase();
      return platform === 'ios' || platform === 'android';
    } catch {
      return false;
    }
  }

  return false;
}

export function getRuntimePlatform(): RuntimePlatform {
  const cap = getCapacitorGlobal();
  if (cap && typeof cap.getPlatform === 'function') {
    try {
      const raw = cap.getPlatform().toLowerCase();
      const nativeAllowed =
        typeof cap.isNativePlatform === 'function'
          ? Boolean(cap.isNativePlatform())
          : true;
      if (nativeAllowed && (raw === 'ios' || raw === 'android')) {
        return raw;
      }
    } catch {
      return 'web';
    }
  }

  return 'web';
}

export function parseTryVibeDeepLink(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') {
    return null;
  }

  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > MAX_DEEP_LINK_LENGTH ||
    trimmed.startsWith('//') ||
    trimmed.includes('\\') ||
    hasControlChar(trimmed) ||
    hasRawTraversalSegment(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  const protocol = parsed.protocol.toLowerCase();

  if (protocol === 'tryvibe:') {
    if (parsed.username || parsed.password || parsed.port) {
      return null;
    }
    const hostSegment = parsed.hostname.toLowerCase();
    const rawPathname = parsed.pathname || '';
    const combinedPath = hostSegment
      ? `/${hostSegment}${rawPathname === '/' ? '' : rawPathname}`
      : rawPathname || '/';

    const normalizedPath =
      combinedPath.length > 1 && combinedPath.endsWith('/')
        ? combinedPath.slice(0, -1)
        : combinedPath;

    if (!isAllowedStorefrontRoute(normalizedPath)) {
      return null;
    }

    return finalizeStorefrontDeepLinkTarget(
      normalizedPath,
      parsed.search,
      parsed.hash,
    );
  }

  if (isTrustedOriginUrl(parsed)) {
    const rawPathname = parsed.pathname || '/';
    const normalizedPath =
      rawPathname.length > 1 && rawPathname.endsWith('/')
        ? rawPathname.slice(0, -1)
        : rawPathname;

    if (!isAllowedStorefrontRoute(normalizedPath)) {
      return null;
    }

    return finalizeStorefrontDeepLinkTarget(
      normalizedPath,
      parsed.search,
      parsed.hash,
    );
  }

  return null;
}

export async function triggerAtelierHaptic(
  style: AtelierHapticStyle = 'light',
): Promise<void> {
  const cap = getCapacitorGlobal();
  const haptics = cap?.Plugins?.Haptics;

  if (isNativeCapacitorApp() && haptics) {
    try {
      if (
        style === 'selection' &&
        typeof haptics.selectionChanged === 'function'
      ) {
        await haptics.selectionChanged();
        return;
      }
      if (typeof haptics.impact === 'function') {
        await haptics.impact({
          style: style === 'medium' ? 'MEDIUM' : 'LIGHT',
        });
        return;
      }
    } catch {
      return;
    }
  }

  const nav = getRuntimeNavigator();
  if (nav && typeof nav.vibrate === 'function') {
    try {
      const duration = style === 'medium' ? 18 : style === 'selection' ? 6 : 10;
      nav.vibrate(duration);
    } catch {
      return;
    }
  }
}

export async function shareAtelierLink(
  payload: ShareAtelierPayload,
): Promise<ShareAtelierOutcome> {
  const title = typeof payload.title === 'string' ? payload.title.trim() : '';
  const text = typeof payload.text === 'string' ? payload.text.trim() : '';
  const url = typeof payload.url === 'string' ? payload.url.trim() : '';

  const cap = getCapacitorGlobal();
  const nativeShare = cap?.Plugins?.Share;
  if (isNativeCapacitorApp() && nativeShare && typeof nativeShare.share === 'function') {
    try {
      await nativeShare.share({
        title,
        text,
        url,
        dialogTitle: title || 'Chia sẻ từ TryVibe Fashion Store',
      });
      return 'native';
    } catch {
      // Fall through to web share / clipboard fallback if native share is unavailable
    }
  }

  const nav = getRuntimeNavigator();
  if (nav && typeof nav.share === 'function') {
    try {
      await nav.share({ title, text, url });
      return 'web-share';
    } catch (error) {
      if (
        error &&
        typeof error === 'object' &&
        'name' in error &&
        (error as { name?: unknown }).name === 'AbortError'
      ) {
        return 'web-share';
      }
    }
  }

  if (nav?.clipboard && typeof nav.clipboard.writeText === 'function') {
    try {
      await nav.clipboard.writeText(url || text || title);
      return 'clipboard';
    } catch {
      return 'unsupported';
    }
  }

  return 'unsupported';
}

export async function captureAtelierPhotoNative(): Promise<NativeCapturedPhoto | null> {
  if (!isNativeCapacitorApp()) {
    return null;
  }

  const camera = getCapacitorGlobal()?.Plugins?.Camera;
  if (!camera || typeof camera.getPhoto !== 'function') {
    return null;
  }

  try {
    const result = await camera.getPhoto({
      quality: 90,
      allowEditing: false,
      resultType: 'dataUrl',
      source: 'PROMPT',
      correctOrientation: true,
    });

    const format =
      typeof result?.format === 'string' && result.format.trim().length > 0
        ? result.format.trim().toLowerCase()
        : 'jpeg';

    if (
      typeof result?.dataUrl === 'string' &&
      result.dataUrl.startsWith('data:image/')
    ) {
      return {
        dataUrl: result.dataUrl,
        format,
      };
    }

    if (
      typeof result?.base64String === 'string' &&
      result.base64String.trim().length > 0
    ) {
      return {
        dataUrl: `data:image/${format};base64,${result.base64String.trim()}`,
        format,
      };
    }

    return null;
  } catch {
    return null;
  }
}

export function registerNativeDeepLinkListener(
  onPath: (path: string) => void,
): () => void {
  if (!isNativeCapacitorApp()) {
    return () => {};
  }

  const appPlugin = getCapacitorGlobal()?.Plugins?.App;
  if (!appPlugin) {
    return () => {};
  }

  let disposed = false;
  let listenerHandle: CapacitorPluginListenerHandle | null = null;

  const dispatchUrl = (rawUrl?: string | null) => {
    if (disposed || typeof rawUrl !== 'string') {
      return;
    }
    const safePath = parseTryVibeDeepLink(rawUrl);
    if (safePath) {
      onPath(safePath);
    }
  };

  if (typeof appPlugin.getLaunchUrl === 'function') {
    Promise.resolve(appPlugin.getLaunchUrl())
      .then((launch) => {
        dispatchUrl(launch?.url);
      })
      .catch(() => undefined);
  }

  if (typeof appPlugin.addListener === 'function') {
    try {
      const maybePromise = appPlugin.addListener('appUrlOpen', (event) => {
        dispatchUrl(event?.url);
      });

      Promise.resolve(maybePromise)
        .then((handle) => {
          if (disposed) {
            void Promise.resolve(handle?.remove?.()).catch(() => undefined);
            return;
          }
          listenerHandle = handle ?? null;
        })
        .catch(() => undefined);
    } catch {
      return () => {};
    }
  }

  return () => {
    disposed = true;
    const handle = listenerHandle;
    listenerHandle = null;
    if (handle && typeof handle.remove === 'function') {
      void Promise.resolve(handle.remove()).catch(() => undefined);
    }
  };
}
