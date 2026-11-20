import { s3Keys, type InstanceConfig, type RunRequest } from '@ks/contracts';
import { buildInstanceSet, hashInstanceSet } from '@ks/instances';
import { nowIso, type Stores } from '@ks/persistence';

export const instanceConfigOf = (request: RunRequest): InstanceConfig => ({ seed: request.seed, ...request.instances });
export const instancesKeyOf = (request: RunRequest): string => s3Keys.instanceSet(hashInstanceSet(instanceConfigOf(request)));

/** `instances/<hash>.json`, generated only when missing (Q33: instance sets are the only cache). */
export async function ensureInstanceSet(store: Stores['store'], config: InstanceConfig): Promise<string> {
  const key = s3Keys.instanceSet(hashInstanceSet(config));
  if (!(await store.exists(key))) await store.putJson(key, buildInstanceSet(config));
  return key;
}

/** State `Instances` (PLAN §7): the run's instance set in S3, phase `instances` closed. */
export async function instancesStep(stores: Stores, runId: string): Promise<{ runId: string; instancesKey: string }> {
  const run = await stores.repo.get(runId);
  if (!run) throw new Error(`run ${runId} not found`);
  const instancesKey = await ensureInstanceSet(stores.store, instanceConfigOf(run.request));
  const end = nowIso();
  await stores.repo.update(runId, (r) => ({ ...r, phases: { ...r.phases, instances: { start: r.phases.instances?.start ?? end, end } } }));
  return { runId, instancesKey };
}
