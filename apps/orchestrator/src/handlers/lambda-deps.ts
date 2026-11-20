import { loadConfig, orchestratorEnvSchema } from '@ks/config';
import { createDeps } from '../deps';
import type { Deps } from '../steps';

let deps: Deps | undefined;

/** Built once per Lambda container (Step Functions + EC2). */
export const lambdaDeps = (): Deps => (deps ??= createDeps(loadConfig(orchestratorEnvSchema), { local: false }));
