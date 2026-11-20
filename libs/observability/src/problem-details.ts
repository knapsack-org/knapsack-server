import { STATUS_CODES } from 'node:http';
import { Catch, HttpException, type ArgumentsHost, type ExceptionFilter } from '@nestjs/common';
import { CACHE_CONTROL, CORRELATION_HEADER, type ProblemDetails } from '@ks/contracts';
import type { Logger } from '@aws-lambda-powertools/logger';
import type { Request, Response } from 'express';
import { resolveCorrelationId } from './correlation';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

interface IssueLike {
  path?: ReadonlyArray<PropertyKey>;
  message?: string;
}

function issuesOf(value: unknown): IssueLike[] | undefined {
  const issues = (value as { issues?: unknown } | null)?.issues;
  return Array.isArray(issues) ? (issues as IssueLike[]) : undefined;
}

/** zod issues from a `ZodError` or a nestjs-zod `ZodValidationException` (`getZodError()`), else undefined. */
function zodIssues(exception: unknown): IssueLike[] | undefined {
  const getter = (exception as { getZodError?: () => unknown } | null)?.getZodError;
  if (typeof getter === 'function') return issuesOf(getter.call(exception));
  if ((exception as { name?: string } | null)?.name === 'ZodError') return issuesOf(exception);
  return undefined;
}

function titleFor(status: number): string {
  return STATUS_CODES[status] ?? 'Error';
}

function httpDetail(exception: HttpException): string | null {
  const response = exception.getResponse();
  if (typeof response === 'string') return response;
  const message = (response as { message?: unknown }).message;
  if (typeof message === 'string') return message;
  if (Array.isArray(message)) return message.map(String).join('; ');
  return exception.message || null;
}

/**
 * Map any thrown value to RFC 9457 problem details (`problemDetailsSchema`). zod failures → 400 with `errors[]`,
 * HttpExceptions keep their status, everything else is a 500 whose detail never leaks internals or stack traces.
 */
export function toProblemDetails(exception: unknown, instance?: string): ProblemDetails {
  const issues = zodIssues(exception);
  if (issues) {
    return {
      type: 'about:blank',
      title: titleFor(400),
      status: 400,
      detail: 'The request parameters are not valid.',
      instance,
      errors: issues.map((i) => ({ path: (i.path ?? []).map(String).join('.'), message: i.message ?? 'Invalid value' })),
    };
  }
  if (exception instanceof HttpException) {
    const status = exception.getStatus();
    // A typed problem (`PROBLEM_TYPES`) and its field errors travel in the exception body: `{type, message, errors}`.
    const body = exception.getResponse() as { type?: unknown; errors?: ProblemDetails['errors'] };
    const type = typeof body === 'object' && typeof body.type === 'string' ? body.type : 'about:blank';
    const errors = typeof body === 'object' && Array.isArray(body.errors) ? { errors: body.errors } : {};
    return { type, title: titleFor(status), status, detail: status >= 500 ? null : httpDetail(exception), instance, ...errors };
  }
  return { type: 'about:blank', title: titleFor(500), status: 500, detail: 'An unexpected error occurred.', instance };
}

/** Global exception filter: every error is `application/problem+json`, carries `x-correlation-id` and is never cached. */
@Catch()
export class ProblemDetailsFilter implements ExceptionFilter {
  constructor(private readonly logger: Logger) {}

  catch(exception: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    const req = http.getRequest<Request>();
    const res = http.getResponse<Response>();
    const correlationId = resolveCorrelationId(req);
    const problem = { ...toProblemDetails(exception, req.path), correlationId };
    if (problem.status >= 500) {
      this.logger.error('request failed', { correlationId, path: req.path, error: exception as Error });
    } else {
      this.logger.info('request rejected', { correlationId, path: req.path, status: problem.status, detail: problem.detail });
    }
    if (res.headersSent) return;
    res
      .status(problem.status)
      .setHeader(CORRELATION_HEADER, correlationId)
      .setHeader('Cache-Control', CACHE_CONTROL.noStore)
      .setHeader('Content-Type', PROBLEM_CONTENT_TYPE)
      .send(JSON.stringify(problem));
  }
}
