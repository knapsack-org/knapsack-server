import type { Logger } from '@aws-lambda-powertools/logger';
import type { OrchestratorEnv } from '@ks/config';
import { COMPUTERS, DEFAULT_COMPUTER, isTerminalStatus, s3Keys, type EnvProgress, type Environment, type Run, type RunRequest, type Vm, type WorkerJob } from '@ks/contracts';
import { nowIso, type Stores } from '@ks/persistence';
import { instancesKeyOf } from '../../instances/src/instance-step';
import type { WorkerLauncher } from './launchers';

/** Starts and stops run executions: Step Functions on AWS, the in-process LocalRunner locally (PLAN §6 ports). */
export interface RunStarter {
  /** Start the run; returns the execution ARN when there is one. */
  start(runId: string): Promise<string | undefined>;
  stop(run: Run): Promise<void>;
}

export interface Deps extends Stores {
  config: OrchestratorEnv;
  launcher: WorkerLauncher;
  starter: RunStarter;
  log: Pick<Logger, 'info' | 'warn' | 'error'>;
}

export class RunCancelledError extends Error {
  constructor(runId: string) {
    super(`run ${runId} is no longer active`);
    this.name = 'RunCancelled';
  }
}

export class NotCancellableError extends Error {
  constructor(readonly status: Run['status']) {
    super(`a ${status} run cannot be cancelled`);
    this.name = 'NotCancellable';
  }
}

const freshEnv = (total: number): EnvProgress => ({
  state: 'booting',
  vm: null,
  processes: null,
  instancesDone: 0,
  instancesTotal: total,
  currentAlgorithm: null,
  startedAt: null,
  etaSeconds: null,
});

/** State `Prepare`: (re)assert the lock, status `preparing`, close `queued`, open `instances`. */
export async function prepare(d: Deps, runId: string): Promise<{ runId: string; envs: Environment[] }> {
  if (!(await d.repo.acquireLock(runId))) throw new Error(`run ${runId}: another run holds the lock`);
  const now = nowIso();
  const run = await d.repo.update(runId, (r) =>
    r.status === 'queued' || r.status === 'preparing'
      ? { ...r, status: 'preparing', phases: { ...r.phases, queued: { start: r.phases.queued?.start ?? r.createdAt, end: now }, instances: { start: now, end: null } } }
      : undefined,
  );
  if (!run || run.status !== 'preparing') throw new RunCancelledError(runId);
  return { runId, envs: run.request.environments };
}

/**
 * The request a worker gets: without `use_case` (ADR 0026), `computers` (ADR 0029) or `instances.capacity_items`
 * (ADR 0032). Neither the worker nor the benchmarks use them: a worker image parses the job with the strict request
 * schema of its own build, and both benchmarks merge `instances` into their own settings, rejecting keys they do not
 * know, before replacing it with the instance file's `instance_config` (the capacities come from that file).
 */
export function workerRequest(request: RunRequest): RunRequest {
  const copy = { ...request };
  delete copy.use_case;
  delete copy.computers;
  if (copy.instances.capacity_items !== undefined) {
    copy.instances = { ...copy.instances };
    delete copy.instances.capacity_items;
  }
  return copy;
}

/** State `StartWorker`: job.json with the task token, env `booting`, then a VM or a container (PLAN §6). */
/** `market` set = the retry after a Spot interruption (on-demand); unset = the market of the run's computer. */
export async function startWorker(d: Deps, runId: string, env: Environment, taskToken: string | null, market?: Vm['market']): Promise<Vm | null> {
  const run = await d.repo.get(runId);
  if (!run || isTerminalStatus(run.status)) throw new RunCancelledError(runId);
  const job: WorkerJob = {
    runId,
    env,
    request: workerRequest(run.request),
    instancesKey: instancesKeyOf(run.request),
    processes: d.config.WORKER_PROCESSES ?? null,
    taskToken,
    table: d.config.TABLE_NAME,
    bucket: d.config.BUCKET_NAME,
  };
  const jobKey = s3Keys.job(runId, env);
  await d.store.putJson(jobKey, job);
  const now = nowIso();
  await d.repo.update(runId, (r) =>
    isTerminalStatus(r.status)
      ? undefined
      : {
          ...r,
          status: r.status === 'preparing' ? 'starting' : r.status,
          phases: { ...r.phases, boot: r.phases.boot ?? { start: now, end: null } },
          envs: { ...r.envs, [env]: freshEnv(r.request.instances.count) },
        },
  );
  const computer = COMPUTERS[run.request.computers?.[env] ?? DEFAULT_COMPUTER];
  const vm = await d.launcher.launch({ runId, env, jobUri: `s3://${d.config.BUCKET_NAME}/${jobKey}`, market: market ?? computer.market, instanceType: computer.type });
  if (vm) await d.repo.update(runId, (r) => (r.envs[env] ? { ...r, envs: { ...r.envs, [env]: { ...r.envs[env], vm } } } : undefined));
  return vm;
}

/** Start queued runs while the lock is free; a run whose start fails is failed (and the next one tried). */
export async function startNext(d: Deps): Promise<string | undefined> {
  if (!(await d.repo.runsEnabled())) return undefined;
  const runId = await d.repo.claimNext();
  if (!runId) return undefined;
  try {
    const executionArn = await d.starter.start(runId);
    if (executionArn) await d.repo.update(runId, (r) => ({ ...r, executionArn }));
  } catch (err) {
    d.log.error('could not start run', { runId, error: err as Error });
    await fail(d, runId, { code: 'StartFailed', message: String((err as Error).message ?? err) });
  }
  return runId;
}

async function release(d: Deps, runId: string): Promise<void> {
  if (await d.repo.releaseLock(runId)) await startNext(d);
}

/** State `Finish`: status `succeeded`, close `output`, release the lock, start the oldest queued run. */
export async function finish(d: Deps, runId: string): Promise<void> {
  const now = nowIso();
  await d.repo.update(runId, (r) =>
    isTerminalStatus(r.status) ? undefined : { ...r, status: 'succeeded', phases: { ...r.phases, output: { start: r.phases.output?.start ?? now, end: now } } },
  );
  await release(d, runId);
}

/** State `Fail` (Catch of every state): stop the workers, status `failed`, release the lock. */
export async function fail(d: Deps, runId: string, error: { code: string; message: string }): Promise<void> {
  await d.launcher.stop(runId).catch((err: unknown) => d.log.error('could not stop workers', { runId, error: err as Error }));
  let failedNow = false; // set by the attempt that wrote: another writer may have ended the run first
  const run = await d.repo.update(runId, (r) => {
    failedNow = !isTerminalStatus(r.status);
    return failedNow ? { ...r, status: 'failed', error } : undefined;
  });
  // A failed run gives its credits back (ADR 0028); a cancelled one stays charged.
  if (failedNow && run?.credits) await d.repo.refundCredits(run.createdBy, run.credits);
  await release(d, runId);
}

/**
 * Local API start (LOCAL=1): the LocalRunner executions of the previous process are gone, so no run can be active yet.
 * Fail every run past the queue that has not ended, and the lock holder whatever its status (a queued holder was
 * claimed but never prepared; a finished or missing one kept the lock): `fail` stops its workers, releases the lock
 * and starts the next queued run. Never on AWS, where Step Functions executions outlive the API. Returns the failed runs.
 */
export async function failOrphanedRuns(d: Deps): Promise<string[]> {
  const ids = new Set(await d.repo.activeRunIds());
  const holder = await d.repo.activeRunId();
  if (holder) ids.add(holder);
  const failed: string[] = [];
  for (const runId of ids) {
    const run = await d.repo.get(runId);
    if (run?.status === 'queued' && runId !== holder) continue; // still waiting in the queue: not orphaned
    if (run?.status === 'queued') await d.repo.dequeue(run); // a queue row left behind would be claimed again
    if (run && !isTerminalStatus(run.status)) failed.push(runId);
    d.log.warn('failing a run left active by the previous API process', { runId, status: run?.status });
    await fail(d, runId, { code: 'Orphaned', message: 'the local API restarted while this run was active' });
  }
  await startNext(d); // the lock may have been free already, with runs waiting
  return failed;
}

/** `POST /runs/{id}/cancel` (Q37): a queued run leaves the queue; an active one is stopped. */
export async function cancel(d: Deps, runId: string): Promise<Run | undefined> {
  const run = await d.repo.get(runId);
  if (!run) return undefined;
  if (isTerminalStatus(run.status)) throw new NotCancellableError(run.status);
  if (run.status === 'queued') await d.repo.dequeue(run);
  else {
    await d.starter.stop(run).catch((err: unknown) => d.log.warn('could not stop the execution', { runId, error: err as Error }));
    await d.launcher.stop(runId);
  }
  const updated = await d.repo.update(runId, (r) => (isTerminalStatus(r.status) ? undefined : { ...r, status: 'cancelled' }));
  await release(d, runId);
  return updated;
}
