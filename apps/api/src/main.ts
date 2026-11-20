// Local HTTP server (`pnpm dev:api`, :8095): REST + SSE, LocalRunner + DockerLauncher when LOCAL=1 (PLAN §2).
import { apiEnvSchema, loadConfig } from '@ks/config';
import { getObservability } from '@ks/observability';
import { createApiApp } from './bootstrap';
import { SERVICE_NAME } from './tokens';

async function main(): Promise<void> {
  const { PORT } = loadConfig(apiEnvSchema);
  const app = await createApiApp();
  await app.listen(PORT);
  getObservability(SERVICE_NAME).logger.info(`api listening on http://localhost:${PORT}/api/v1`);
}

main().catch((err: unknown) => {
  console.error(err);
  process.exit(1);
});
