import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { instanceSetSchema, s3Keys, workerJobSchema, type Environment, type RawFile } from '@ks/contracts';
import { extractRaw } from '@ks/output';
import { nowIso, type Stores } from '@ks/persistence';
import type { LaunchRequest, WorkerLauncher } from '../../apps/orchestrator/src/launchers';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rawOf = new Map<Environment, RawFile>();
function fixtureRaw(env: Environment): RawFile {
  if (!rawOf.has(env)) rawOf.set(env, extractRaw(JSON.parse(readFileSync(join(__dirname, '../fixtures/v3', `run-${env}.json`), 'utf8'))).raw);
  return rawOf.get(env)!;
}

/**
 * Fake worker-agent (PLAN §14): replays the raw results of the v3 fixtures for the job's instances, writing progress
 * and the local completion protocol of decisions D9 (version+1 per write, starting → running, uploads before `done`).
 * Runs in-process behind the WorkerLauncher port, so the e2e suite needs no image build.
 */
export class FakeWorkerLauncher implements WorkerLauncher {
  readonly launched: LaunchRequest[] = [];
  private readonly stopped = new Set<string>();
  stepMs = 50;
  processes = 2;
  failEnv: Environment | undefined;

  constructor(private readonly stores: Stores) {}

  async launch(request: LaunchRequest): Promise<null> {
    this.launched.push(request);
    void this.replay(request).catch(() => undefined);
    return null;
  }

  async stop(runId: string): Promise<number> {
    this.stopped.add(runId);
    return 1;
  }

  async stopOlderThan(): Promise<number> {
    return 0;
  }

  private async replay({ runId, env, jobUri }: LaunchRequest): Promise<void> {
    const { repo, store } = this.stores;
    const job = workerJobSchema.parse(await store.getJson(jobUri.replace(/^s3:\/\/[^/]+\//, '')));
    const set = instanceSetSchema.parse(await store.getJson(job.instancesKey));
    const setEnv = (patch: Record<string, unknown>, status?: 'running') =>
      repo.update(runId, (r) => (r.envs[env] ? { ...r, ...(status && r.status === 'starting' ? { status } : {}), envs: { ...r.envs, [env]: { ...r.envs[env], ...patch } } } : undefined));
    await setEnv({ state: 'running', startedAt: nowIso(), processes: this.processes }, 'running');
    const raw = fixtureRaw(env);
    for (let i = 0; i < set.instances.length; i++) {
      if (this.stopped.has(runId)) return;
      await sleep(this.stepMs);
      await setEnv({ instancesDone: i + 1, currentAlgorithm: raw.algorithms[i % raw.algorithms.length].id, etaSeconds: ((set.instances.length - i - 1) * this.stepMs) / 1000 });
    }
    if (this.failEnv === env) {
      await setEnv({ state: 'failed' });
      return;
    }
    await setEnv({ state: 'uploading' });
    for (let k = 0; k < this.processes; k++) {
      const ids = new Set(set.instances.filter((inst) => inst.id % this.processes === k).map((inst) => inst.id));
      const shard: RawFile = { ...raw, instance_config: set.instance_config, instances: raw.instances.filter((inst) => ids.has(inst.id)) };
      await store.putJson(s3Keys.rawShard(runId, env, k), shard);
    }
    await setEnv({ state: 'done', etaSeconds: 0 });
  }
}
