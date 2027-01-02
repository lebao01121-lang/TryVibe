import { NextResponse, type NextRequest } from 'next/server';
import {
  isAuthGateWhitelistedPath,
  isProtectedServicePath,
  isSearchOrSocialCrawler,
} from './lib/auth-gate';

const REFRESH_COOKIE_NAME = 'atelier_refresh_token';
const ATTRIBUTION_COOKIE_NAME = 'tv_attrib_v1';
const ATTRIBUTION_COOKIE_MAX_AGE_SEC = 30 * 24 * 60 * 60;

function cleanQueryParam(value: string | null): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 120) : undefined;
}

function attachAttributionCookieIfPresent(
  request: NextRequest,
  response: NextResponse,
): void {
  const params = request.nextUrl.searchParams;
  const utmSource = cleanQueryParam(params.get('utm_source'));
  const utmMedium = cleanQueryParam(params.get('utm_medium'));
  const utmCampaign = cleanQueryParam(params.get('utm_campaign'));
  const utmContent = cleanQueryParam(params.get('utm_content'));
  const rawRef = cleanQueryParam(params.get('ref'));
  const explicitAff = cleanQueryParam(params.get('affiliate') ?? params.get('aff'));
  const explicitReferral = cleanQueryParam(params.get('referral'));

  let affiliateCode = explicitAff;
  let referralCode = explicitReferral;
  if (rawRef) {
    const upper = rawRef.toUpperCase();
    if (upper.startsWith('TV-')) {
      referralCode = referralCode ?? upper;
    } else {
      affiliateCode = affiliateCode ?? upper;
    }
  }

  if (
    !utmSource &&
    !utmMedium &&
    !utmCampaign &&
    !utmContent &&
    !affiliateCode &&
    !referralCode
  ) {
    return;
  }

  const snapshot = {
    ...(utmSource ? { utmSource } : {}),
    ...(utmMedium ? { utmMedium } : {}),
    ...(utmCampaign ? { utmCampaign } : {}),
    ...(utmContent ? { utmContent } : {}),
    ...(affiliateCode ? { affiliateCode } : {}),
    ...(referralCode ? { referralCode } : {}),
    landingPath: `${request.nextUrl.pathname}${request.nextUrl.search}`.slice(0, 300),
    capturedAt: new Date().toISOString(),
  };

  response.cookies.set(
    ATTRIBUTION_COOKIE_NAME,
    encodeURIComponent(JSON.stringify(snapshot)),
    {
      path: '/',
      maxAge: ATTRIBUTION_COOKIE_MAX_AGE_SEC,
      sameSite: 'lax',
      secure: request.nextUrl.protocol === 'https:',
    },
  );
}

function hasValidAuthSessionCookie(request: NextRequest): boolean {
  const refreshCookie = request.cookies.get(REFRESH_COOKIE_NAME)?.value?.trim();
  return Boolean(refreshCookie && refreshCookie.length >= 16);
}

/**
 * Builds a safe same-origin `callbackUrl` preserving full query params
 * (e.g. `/phoi-do?preset=...&productId=...&occasion=...`) while blocking
 * protocol-relative redirects (`//evil.com`).
 */
export function buildLoginCallbackTarget(
  pathname: string,
  search: string,
): string {
  const safePath =
    pathname.startsWith('/') && !pathname.startsWith('//') ? pathname : '/';
  const normalizedSearch =
    search && search.startsWith('?') ? search : search ? `?${search}` : '';
  return `${safePath}${normalizedSearch}`.slice(0, 1024);
}

export function middleware(request: NextRequest) {
  const { pathname, search } = request.nextUrl;

  // Never interfere with sandboxed storage object proxy responses
  if (pathname.startsWith('/storage/')) {
    return NextResponse.next();
  }

  // Never block Next.js internals, static assets, BFF/API proxies, or whitelisted routes
  if (
    pathname.startsWith('/_next/') ||
    pathname.startsWith('/api/') ||
    pathname.startsWith('/bff/') ||
    pathname.startsWith('/socket.io/') ||
    pathname.startsWith('/models/') ||
    pathname === '/favicon.ico' ||
    pathname === '/icon.svg' ||
    isAuthGateWhitelistedPath(pathname)
  ) {
    const passthrough = NextResponse.next();
    attachAttributionCookieIfPresent(request, passthrough);
    return passthrough;
  }

  // Never block legitimate search engine & social commerce crawlers
  const userAgent = request.headers.get('user-agent');
  if (isSearchOrSocialCrawler(userAgent)) {
    return NextResponse.next();
  }

  // Enforce mandatory authentication on direct visits to customer service routes
  if (isProtectedServicePath(pathname) && !hasValidAuthSessionCookie(request)) {
    // Do not return a cacheable redirect for client-router prefetches, avoiding post-login redirect loops
    if (request.headers.get('sec-fetch-dest') === 'empty') {
      return new NextResponse(null, { status: 204 });
    }
    const callbackTarget = buildLoginCallbackTarget(pathname, search);
    const loginUrl = request.nextUrl.clone();
    loginUrl.pathname = '/dang-nhap';
    loginUrl.search = '';
    loginUrl.searchParams.set('callbackUrl', callbackTarget);
    loginUrl.searchParams.set('reason', 'auth_required');

    const redirectResponse = NextResponse.redirect(loginUrl, 307);
    attachAttributionCookieIfPresent(request, redirectResponse);
    return redirectResponse;
  }

  const response = NextResponse.next();
  attachAttributionCookieIfPresent(request, response);
  return response;
}

export const config = {
  matcher: [
    /*
     * Run on all storefront routes except Next.js static chunks and common image/font extensions.
     */
    '/((?!_next/static|_next/image|favicon\\.ico|icon\\.svg|.*\\.(?:png|jpg|jpeg|webp|gif|svg|ico|woff|woff2|ttf|otf|glb|gltf|mp4|webm)$).*)',
  ],
};
