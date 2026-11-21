import {
  INSTANCES_FILE_NAME,
  isTerminalStatus,
  instanceSetSchema,
  PHASES,
  rawFileSchema,
  runFileName,
  s3Keys,
  workerResultSchema,
  type Environment,
  type Manifest,
  type Run,
  type WorkerResult,
} from '@ks/contracts';
import { buildRunFile, gzipJson, validateRunFile, type ServerBlock } from '@ks/output';
import { nowIso, type Stores } from '@ks/persistence';
import { instancesKeyOf } from '../../instances/src/instance-step';
import { RunCancelledError } from '../../orchestrator/src/steps';

/** One Parallel branch result: the worker's SendTaskSuccess output plus its env. */
export type EnvResult = WorkerResult & { env: Environment };

export interface CodeInfo {
  serverVersion: string;
  region: string;
  benchmarkSha: Partial<Record<Environment, string>>;
  imageDigest: Partial<Record<Environment, string>>;
}

const seconds = (from?: string | null, to?: string | null) => (from && to ? Math.max(0, (Date.parse(to) - Date.parse(from)) / 1000) : null);

/** State `Output` (PLAN §6, §7): one validated `<env>.json.gz` per env, `instances.json.gz` and the manifest. */
export async function formatRun(stores: Stores, code: CodeInfo, runId: string, results: EnvResult[]): Promise<Run['outputs']> {
  const now = nowIso();
  // Boot ends when the first worker started; execution ends now; output starts now.
  const run = await stores.repo.update(runId, (r) => {
    // A cancel (StopExecution) can land while this Lambda runs: never revive a finished run.
    if (isTerminalStatus(r.status)) return undefined;
    const started = Object.values(r.envs).map((e) => e?.startedAt).filter((s): s is string => !!s).sort()[0] ?? now;
    const bootStart = r.phases.boot?.start ?? started;
    return {
      ...r,
      status: 'formatting',
      phases: { ...r.phases, boot: { start: bootStart, end: started }, execution: { start: started, end: now }, output: { start: now, end: null } },
    };
  });
  if (!run) throw new Error(`run ${runId} not found`);
  if (run.status !== 'formatting') throw new RunCancelledError(runId);
  const instanceSet = instanceSetSchema.parse(await stores.store.getJson(instancesKeyOf(run.request)));
  const phases_s = Object.fromEntries(PHASES.map((p) => [p, seconds(run.phases[p]?.start, run.phases[p]?.end)])) as ServerBlock['phases_s'];

  const files: Partial<Record<Environment, string>> = {};
  for (const { env, ...rest } of results) {
    const result = workerResultSchema.parse(rest);
    const raws = await Promise.all(result.rawKeys.map(async (key) => rawFileSchema.parse(await stores.store.getJson(key))));
    const server: ServerBlock = {
      run_id: runId,
      request: run.request,
      code: { benchmark_sha: code.benchmarkSha[env] ?? null, server_version: code.serverVersion, image_digest: code.imageDigest[env] ?? null },
      vm: result.vm && { type: result.vm.type, market: result.vm.market, vcpus: result.vcpus ?? result.processes, region: code.region },
      processes: result.processes,
      phases_s,
    };
    const file = buildRunFile({
      raws,
      instanceSet,
      server,
      instanceSetFile: INSTANCES_FILE_NAME,
      totalTimeSeconds: seconds(run.envs[env]?.startedAt, now) ?? undefined,
    });
    validateRunFile(file, Object.assign({}, ...raws.map((r) => r.algorithm_schemas)));
    const key = s3Keys.runObject(runId, runFileName(env));
    await stores.store.putGzip(key, gzipJson(file));
    files[env] = key;
  }
  await stores.store.putGzip(s3Keys.runObject(runId, INSTANCES_FILE_NAME), gzipJson(instanceSet));
  const manifest: Manifest = {
    run_id: runId,
    created: run.createdAt,
    request: run.request,
    files: Object.fromEntries(Object.keys(files).map((env) => [env, runFileName(env as Environment)])),
    instances: INSTANCES_FILE_NAME,
    status: 'succeeded',
  };
  await stores.store.putJson(s3Keys.manifest(runId), manifest);
  const outputs = { manifest: s3Keys.manifest(runId), files };
  await stores.repo.update(runId, (r) => (isTerminalStatus(r.status) ? undefined : { ...r, outputs }));
  return outputs;
}
