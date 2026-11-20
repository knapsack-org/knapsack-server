import { Logger } from '@aws-lambda-powertools/logger';
import { Tracer } from '@aws-lambda-powertools/tracer';

/** Powertools factories. No Metrics: the CloudWatch free tier is used up by NexusBench (PLAN P3). */
export interface Observability {
  logger: Logger;
  tracer: Tracer;
}

type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
const cache = new Map<string, Observability>();

/** One Logger/Tracer pair per service name, created once per container. */
export function getObservability(serviceName: string): Observability {
  const existing = cache.get(serviceName);
  if (existing) return existing;
  const logger = new Logger({
    serviceName,
    logLevel: (process.env.LOG_LEVEL as LogLevel | undefined) ?? 'INFO',
    sampleRateValue: 0.01,
  });
  const tracer = new Tracer({ serviceName, enabled: process.env.AWS_LAMBDA_FUNCTION_NAME !== undefined });
  const pair = { logger, tracer };
  cache.set(serviceName, pair);
  return pair;
}

export { Logger, Tracer };
