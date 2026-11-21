import { isTerminalStatus, LIMITS, s3Keys, type Environment, type Run } from '@ks/contracts';
import type { Stores } from '@ks/persistence';
import { instancesStep } from '../../instances/src/instance-step';
import { formatRun, type CodeInfo, type EnvResult } from '../../output/src/format-run';
import { fail, finish, prepare, RunCancelledError, startWorker, type Deps, type RunStarter } from './steps';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export interface LocalRunnerOptions {
  code: CodeInfo;
  pollMs?: number;
  /** Per environment, as `TimeoutSeconds` in the state machine (PLAN §7). */
  envTimeoutMs?: number;
}

/**
 * Step Functions stand-in for `dev:api` (PLAN §2, §7): Prepare → Instances → all envs in parallel (StartWorker, then
 * poll `envs.<env>.state` since local jobs have no task token) → Output → Finish; any error → Fail.
 */
export class LocalRunner implements RunStarter {
  private readonly active = new Map<string, AbortController>();
  /** Settles when the run's execution ended (tests). */
  readonly done = new Map<string, Promise<void>>();
  deps!: Deps;

  constructor(private readonly options: LocalRunnerOptions) {}

  async start(runId: string): Promise<undefined> {
    const controller = new AbortController();
    this.active.set(runId, controller);
    this.done.set(
      runId,
      this.execute(runId, controller.signal).finally(() => this.active.delete(runId)),
    );
    return undefined;
  }

  async stop(run: Run): Promise<void> {
    this.active.get(run.runId)?.abort();
  }

  private async execute(runId: string, signal: AbortSignal): Promise<void> {
    const d = this.deps;
    // Let the caller finish its own bookkeeping (startNext) before the first step.
    await sleep(0);
    try {
      await prepare(d, runId);
      await instancesStep(d, runId);
      const results = await Promise.all((await d.repo.get(runId))!.request.environments.map((env) => this.runEnv(runId, env, signal)));
      if (signal.aborted) return;
      await formatRun(d, this.options.code, runId, results);
      await finish(d, runId);
    } catch (err) {
      if (signal.aborted || err instanceof RunCancelledError) return;
      const e = err as Error;
      d.log.error('local run failed', { runId, error: e });
      await fail(d, runId, { code: e.name || 'Error', message: e.message });
    }
  }

  private async runEnv(runId: string, env: Environment, signal: AbortSignal): Promise<EnvResult> {
    const d = this.deps;
    await startWorker(d, runId, env, null, 'on-demand');
    const deadline = Date.now() + (this.options.envTimeoutMs ?? LIMITS.envTimeoutSeconds * 1000);
    while (!signal.aborted) {
      const run = await d.repo.get(runId);
      const progress = run?.envs[env];
      // a failed or cancelled run (the other env failed): stop polling
      if (!run || !progress || isTerminalStatus(run.status)) throw new RunCancelledError(runId);
      if (progress.state === 'failed') throw Object.assign(new Error(`${env} worker failed`), { name: 'WorkerFailed' });
      if (progress.state === 'done') return this.collect(d, runId, env, progress.processes);
      // The worker-agent writes env states only; the run status follows the first running env.
      if (progress.state === 'running' && run.status === 'starting') await d.repo.update(runId, (r) => (r.status === 'starting' ? { ...r, status: 'running' } : undefined));
      if (Date.now() > deadline) {
        await d.launcher.stop(runId, env);
        throw Object.assign(new Error(`${env} worker timed out`), { name: 'States.Timeout' });
      }
      await sleep(this.options.pollMs ?? 1000);
    }
    throw new RunCancelledError(runId);
  }

  /** The local worker-agent uploads raw shards but sends no SendTaskSuccess: list them instead. */
  private async collect(d: Stores, runId: string, env: Environment, processes: number | null): Promise<EnvResult> {
    const rawKeys = (await d.store.list(`${s3Keys.runPrefix(runId)}${env}/`)).filter((k) => /\/raw-\d+\.json$/.test(k));
    if (!rawKeys.length) throw Object.assign(new Error(`${env} worker uploaded no raw results`), { name: 'WorkerFailed' });
    return { env, rawKeys, processes: processes ?? rawKeys.length, vm: null };
  }
}
