import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import type { ApiEnv } from '@ks/config';
import { API_PREFIX } from '@ks/contracts';
import { CorrelationIdInterceptor, getObservability, PowertoolsNestLogger, ProblemDetailsFilter, securityHeaders } from '@ks/observability';
import { originChecker } from './access';
import { AppModule } from './app.module';
import { originVerify } from './auth';
import { API_CONFIG, SERVICE_NAME } from './tokens';

/** Prefix, origin lock, security headers, CORS only when LOCAL=1, correlation ids, problem+json (NB bootstrap). */
export function configureApi(app: NestExpressApplication): void {
  const { logger } = getObservability(SERVICE_NAME);
  const config = app.get<ApiEnv>(API_CONFIG);
  app.setGlobalPrefix(API_PREFIX);
  app.disable('x-powered-by');
  // Run file uploads (ADR 0022) are about 1 MB. shortcut: Lambda takes at most 6 MB per request; for bigger files,
  // upload to S3 through a presigned URL instead.
  app.useBodyParser('json', { limit: '5mb' });
  // Our own ETags (run version); Express's weak ETags would shadow them.
  app.set('etag', false);
  app.use(originVerify(originChecker(config.ORIGIN_VERIFY_PARAM, config.AWS_REGION)));
  app.use(securityHeaders());
  if (config.LOCAL) app.enableCors({ origin: config.CORS_ORIGIN, allowedHeaders: ['authorization', 'content-type', 'if-none-match', 'last-event-id'], exposedHeaders: ['etag'] });
  app.useGlobalInterceptors(new CorrelationIdInterceptor(logger));
  app.useGlobalFilters(new ProblemDetailsFilter(logger));
}

/** Create and initialise the Nest app on an explicit ExpressAdapter (main.ts, lambda.ts, e2e). */
export async function createApiApp(): Promise<NestExpressApplication> {
  const { logger } = getObservability(SERVICE_NAME);
  const app = await NestFactory.create<NestExpressApplication>(AppModule, new ExpressAdapter(), { logger: new PowertoolsNestLogger(logger) });
  configureApi(app);
  await app.init();
  return app;
}
