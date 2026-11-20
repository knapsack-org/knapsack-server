import { loadConfig, orchestratorEnvSchema, type OrchestratorEnv } from '@ks/config';
import type { Run } from '@ks/contracts';
import { createStores, type Stores } from '@ks/persistence';
import { formatRun, type CodeInfo, type EnvResult } from './format-run';

export const codeInfo = (c: OrchestratorEnv): CodeInfo => ({
  serverVersion: c.SERVER_VERSION,
  region: c.AWS_REGION,
  benchmarkSha: { matlab: c.BENCHMARK_SHA_MATLAB, python: c.BENCHMARK_SHA_PYTHON },
  imageDigest: { matlab: c.IMAGE_DIGEST_MATLAB, python: c.IMAGE_DIGEST_PYTHON },
});

let deps: { stores: Stores; code: CodeInfo } | undefined;

/** Step Functions state `Output` (PLAN §7). Input `{runId, results: [{env, rawKeys, processes, vm}]}` (the Parallel branches). */
export async function handler(event: { runId: string; results: EnvResult[] }): Promise<{ runId: string; outputs: Run['outputs'] }> {
  if (!deps) {
    const config = loadConfig(orchestratorEnvSchema);
    deps = { stores: createStores(config), code: codeInfo(config) };
  }
  return { runId: event.runId, outputs: await formatRun(deps.stores, deps.code, event.runId, event.results) };
}
