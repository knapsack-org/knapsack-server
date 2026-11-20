import type { LoggerService } from '@nestjs/common';
import type { Logger } from '@aws-lambda-powertools/logger';

function extra(params: unknown[]): Record<string, unknown> {
  if (params.length === 0) return {};
  const context = params[params.length - 1];
  const rest = params.slice(0, -1);
  return { ...(typeof context === 'string' ? { nestContext: context } : { params }), ...(rest.length ? { details: rest.map(String) } : {}) };
}

/** Routes Nest's own logs through Powertools so every line is JSON with the current `correlationId` (NB PLAN §10). */
export class PowertoolsNestLogger implements LoggerService {
  constructor(private readonly logger: Logger) {}

  log(message: unknown, ...params: unknown[]): void {
    this.logger.info(String(message), extra(params));
  }

  error(message: unknown, ...params: unknown[]): void {
    this.logger.error(String(message), extra(params));
  }

  warn(message: unknown, ...params: unknown[]): void {
    this.logger.warn(String(message), extra(params));
  }

  debug(message: unknown, ...params: unknown[]): void {
    this.logger.debug(String(message), extra(params));
  }

  verbose(message: unknown, ...params: unknown[]): void {
    this.logger.debug(String(message), extra(params));
  }
}
