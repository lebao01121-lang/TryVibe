import type { NextFunction, Request, Response } from 'express';

/**
 * Express middleware attaching hardened security headers on every BFF response.
 * Applies HSTS (`Strict-Transport-Security`) when `nodeEnv === 'production'`.
 */
export function createSecurityHeadersMiddleware(nodeEnv: string) {
  const isProduction = nodeEnv.trim().toLowerCase() === 'production';

  return (_req: Request, res: Response, next: NextFunction): void => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    res.setHeader('Permissions-Policy', 'camera=(self), microphone=(), geolocation=()');
    if (isProduction) {
      res.setHeader(
        'Strict-Transport-Security',
        'max-age=31536000; includeSubDomains',
      );
    }
    next();
  };
}
