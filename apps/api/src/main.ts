// Local HTTP server (`pnpm dev:api`, :8095): REST + SSE, LocalRunner + DockerLauncher when LOCAL=1 (PLAN §2).
import { apiEnvSchema, loadConfig } from '@ks/config';
import { getObservability } from '@ks/observability';
import { failOrphanedRuns, type Deps } from '../../orchestrator/src/steps';
import { createApiApp } from './bootstrap';
import { DEPS, SERVICE_NAME } from './tokens';

// main.ts is the local server only (Lambda uses lambda.ts): default to the compose stack and Docker workers.
process.env.LOCAL ??= '1';
process.env.LAUNCHER ??= 'docker';
process.env.DYNAMODB_ENDPOINT ??= 'http://localhost:8001';
process.env.S3_ENDPOINT ??= 'http://localhost:9100';

async function main(): Promise<void> {
  const { PORT, LOCAL } = loadConfig(apiEnvSchema);
  const app = await createApiApp();
  const { logger } = getObservability(SERVICE_NAME);
  // The LocalRunner lives in this process: runs a previous process left active would hold the lock forever.
  if (LOCAL) {
    const failed = await failOrphanedRuns(app.get<Deps>(DEPS));
    if (failed.length) logger.warn(`failed ${failed.length} run(s) left active by the previous API process: ${failed.join(', ')}`);
  }
  await app.listen(PORT);
  logger.info(`api listening on http://localhost:${PORT}/api/v1`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
