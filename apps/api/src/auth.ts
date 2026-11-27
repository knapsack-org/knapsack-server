import { CanActivate, ExecutionContext, Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { CACHE_CONTROL, ORIGIN_VERIFY_HEADER } from '@ks/contracts';
import { getObservability, PROBLEM_CONTENT_TYPE } from '@ks/observability';
import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { bearerToken, originChecker, type TokenVerifier } from './access';
import { SERVICE_NAME, TOKEN_VERIFIER } from './tokens';

/** Request with the caller's Cognito / mock-OIDC subject (stored as `createdBy`, never shown) and groups (ADR 0028). */
export type AuthedRequest = Request & { user?: { sub: string; groups: string[] } };

@Injectable()
export class JwtGuard implements CanActivate {
  constructor(@Inject(TOKEN_VERIFIER) private readonly verify: TokenVerifier) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<AuthedRequest>();
    const token = bearerToken(req.headers.authorization);
    if (!token) throw new UnauthorizedException('A bearer token is required.');
    try {
      req.user = await this.verify(token);
    } catch (err) {
      // The reason only (jose code such as ERR_JWT_EXPIRED, or our claim check), never the token.
      const reason = (err as { code?: string }).code ?? (err instanceof Error ? err.message : String(err));
      getObservability(SERVICE_NAME).logger.warn('token rejected', { reason });
      throw new UnauthorizedException('The token is not valid.');
    }
    return true;
  }
}

/** Express middleware for the origin lock (Q16), before every route, health included. */
export function originVerify(check: ReturnType<typeof originChecker>): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    check(req.headers[ORIGIN_VERIFY_HEADER])
      .then((ok) => {
        if (ok) return next();
        res
          .status(403)
          .setHeader('Content-Type', PROBLEM_CONTENT_TYPE)
          .setHeader('Cache-Control', CACHE_CONTROL.noStore)
          .send(JSON.stringify({ type: 'about:blank', title: 'Forbidden', status: 403, detail: 'Requests must come through the CDN.', instance: req.path }));
      })
      .catch(next);
  };
}
