import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from '@ks/contracts';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

/**
 * Express middleware that sets the security headers on every response, errors and 304s included (NB PLAN §8.1, NB D32).
 * Paths for which `withoutCsp` returns true get every header except the Content-Security-Policy.
 */
export function securityHeaders(withoutCsp: (path: string) => boolean = () => false): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) res.setHeader(name, value);
    if (!withoutCsp(req.path)) res.setHeader('content-security-policy', CONTENT_SECURITY_POLICY);
    next();
  };
}
