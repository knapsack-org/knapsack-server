import { randomUUID } from 'node:crypto';
import { getCurrentInvoke } from '@codegenie/serverless-express';
import { Injectable, type CallHandler, type ExecutionContext, type NestInterceptor } from '@nestjs/common';
import { CORRELATION_HEADER } from '@ks/contracts';
import type { Logger } from '@aws-lambda-powertools/logger';
import type { Request, Response } from 'express';
import type { Observable } from 'rxjs';

/** Accepted client-supplied ids; anything else (too long, odd characters) is replaced so it can't pollute logs or headers. */
export const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

type CorrelatedRequest = Request & { correlationId?: string };

/** The API Gateway request id of the current Lambda invocation, when running under serverless-express. */
export function apiGatewayRequestId(): string | undefined {
  const { event } = getCurrentInvoke() as { event?: { requestContext?: { requestId?: unknown } } };
  const id = event?.requestContext?.requestId;
  return typeof id === 'string' && CORRELATION_ID_PATTERN.test(id) ? id : undefined;
}

/**
 * `x-correlation-id` from the request header, else the API Gateway request id, else a new uuid (NB PLAN §7, §10).
 * Memoized on the request so the interceptor and the exception filter agree.
 */
export function resolveCorrelationId(req: Request): string {
  const r = req as CorrelatedRequest;
  if (r.correlationId) return r.correlationId;
  const header = req.headers[CORRELATION_HEADER];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const id = fromHeader && CORRELATION_ID_PATTERN.test(fromHeader) ? fromHeader : (apiGatewayRequestId() ?? randomUUID());
  r.correlationId = id;
  return id;
}

/**
 * Sets `x-correlation-id` on every response, appends `correlationId` to the Powertools log keys and writes one
 * access log line when the response finishes.
 */
@Injectable()
export class CorrelationIdInterceptor implements NestInterceptor {
  constructor(private readonly logger: Logger) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const correlationId = resolveCorrelationId(req);
    res.setHeader(CORRELATION_HEADER, correlationId);
    this.logger.appendKeys({ correlationId });
    const started = Date.now();
    res.once('finish', () => {
      this.logger.info('request completed', {
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Date.now() - started,
        correlationId,
      });
    });
    return next.handle();
  }
}
