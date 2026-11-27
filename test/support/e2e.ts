import { ExpressAdapter, type NestExpressApplication } from '@nestjs/platform-express';
import { Test } from '@nestjs/testing';
import type { ApiEnv } from '@ks/config';
import { isTerminalStatus, type Run } from '@ks/contracts';
import { createStores, ensureBucket, ensureTable } from '@ks/persistence';
import { AppModule } from '../../apps/api/src/app.module';
import { configureApi } from '../../apps/api/src/bootstrap';
import { API_CONFIG, DEPS } from '../../apps/api/src/tokens';
import { createDeps } from '../../apps/orchestrator/src/deps';
import type { Deps } from '../../apps/orchestrator/src/steps';
import { FakeWorkerLauncher } from '../fake-worker/fake-worker';

export interface E2eApp {
  app: NestExpressApplication;
  deps: Deps;
  fake: FakeWorkerLauncher;
  token: string;
  close(): Promise<void>;
}

/**
 * An access token from the mock OIDC issuer (claims of decisions D2). The default user `local-user` is an
 * administrator; scope `openid pro|premium|viewer` gives `local-pro`, `local-premium`, `local-viewer` (ADR 0028).
 */
export async function mockToken(scope = 'openid'): Promise<string> {
  const res = await fetch(`${process.env.OIDC_ISSUER}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'knapview-local', client_secret: 'local', scope }),
  });
  if (!res.ok) throw new Error(`mock OIDC at ${process.env.OIDC_ISSUER} answered ${res.status} (start it with \`pnpm local:up\`)`);
  return ((await res.json()) as { access_token: string }).access_token;
}

/** The api with the in-process LocalRunner and the fake worker, on a fresh table (PLAN §14 e2e). */
export async function createE2eApp(): Promise<E2eApp> {
  await ensureTable(process.env.DYNAMODB_ENDPOINT!, process.env.TABLE_NAME!);
  await ensureBucket(process.env.S3_ENDPOINT!, process.env.BUCKET_NAME!);
  let fake!: FakeWorkerLauncher;
  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(DEPS)
    .useFactory({
      inject: [API_CONFIG],
      factory: (config: ApiEnv) => {
        fake = new FakeWorkerLauncher(createStores(config));
        return createDeps(config, { local: true, launcher: fake, pollMs: 50 });
      },
    })
    .compile();
  const app = moduleRef.createNestApplication<NestExpressApplication>(new ExpressAdapter(), { logger: false });
  configureApi(app);
  await app.init();
  return { app, deps: app.get<Deps>(DEPS), fake, token: await mockToken(), close: () => app.close() };
}

/** Poll until the run reaches a terminal status (or `until` holds). */
export async function waitFor(deps: Deps, runId: string, until: (run: Run) => boolean = (r) => isTerminalStatus(r.status), timeoutMs = 30_000): Promise<Run> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const run = await deps.repo.get(runId);
    if (run && until(run)) return run;
    if (Date.now() > deadline) throw new Error(`run ${runId} stuck in ${run?.status}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}
