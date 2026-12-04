import { runRequestSchema, storedRunRequestSchema, USE_CASES, type Run } from '@ks/contracts';
import type { LaunchRequest } from './launchers';
import { cancel, fail, failOrphanedRuns, NotCancellableError, startNext, startWorker, workerRequest, type Deps } from './steps';

const run = (status: Run['status']): Run => ({
  runId: '01JDZ8K6Q4N2M3P5R7S9T1V3W5',
  version: 1,
  status,
  request: runRequestSchema.parse({}),
  createdAt: '2026-11-20T12:00:00.000Z',
  createdBy: 'u',
  phases: {},
  envs: {},
});

/** Deps with an in-memory run and jest mocks for every port. */
function deps(current: Run, overrides: Partial<Deps['repo']> = {}) {
  let stored = current;
  const repo = {
    get: jest.fn(async () => stored),
    update: jest.fn(async (_id: string, change: (r: Run) => Run | undefined) => {
      const next = change(structuredClone(stored));
      if (next) stored = { ...next, version: stored.version + 1 };
      return stored;
    }),
    releaseLock: jest.fn(async () => true),
    claimNext: jest.fn(async (): Promise<string | undefined> => undefined),
    runsEnabled: jest.fn(async () => true),
    dequeue: jest.fn(async () => undefined),
    ...overrides,
  };
  const d = {
    repo,
    launcher: { stop: jest.fn(async () => 1) },
    starter: { start: jest.fn(async () => 'arn:exec'), stop: jest.fn(async () => undefined) },
    log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
  } as unknown as Deps;
  return { d, repo, stored: () => stored };
}

describe('orchestrator steps', () => {
  it('leaves use_case out of the worker job, and nothing else (ADR 0026)', () => {
    const request = runRequestSchema.parse({ use_case: 'cutting_stock', instances: USE_CASES.cutting_stock.preset });
    const { use_case, ...rest } = request;
    expect(use_case).toBe('cutting_stock');
    expect(workerRequest(request)).toEqual(rest);
    expect(request.use_case).toBe('cutting_stock'); // the stored request keeps it
  });

  it('leaves capacity_items out of the worker job: the benchmarks reject it and read capacities from the file (ADR 0032)', () => {
    const { preset, algorithms } = USE_CASES.cargo_loading;
    const request = runRequestSchema.parse({ use_case: 'cargo_loading', algorithms, instances: preset });
    const job = workerRequest(request);
    expect(job.instances).not.toHaveProperty('capacity_items');
    expect(request.instances.capacity_items).toBe(50); // the stored request keeps it
    expect(storedRunRequestSchema.parse(job).instances).toEqual({ ...job.instances, capacity_ratio: 0.5 }); // still a valid job
  });

  it('leaves computers out of the worker job (ADR 0029)', () => {
    const request = runRequestSchema.parse({ computers: { python: 'c7g.4xlarge-spot' } });
    expect(workerRequest(request)).not.toHaveProperty('computers');
    expect(request.computers).toEqual({ python: 'c7g.4xlarge-spot' });
    expect(() => runRequestSchema.parse({ computers: { python: 'm5.24xlarge-spot' } })).toThrow();
  });

  it('startWorker launches the computer of the run: its type and market, on-demand on the retry (ADR 0029)', async () => {
    const queued = { ...run('preparing'), request: runRequestSchema.parse({ computers: { python: 'c7g.xlarge-on-demand' } }) };
    const t = deps(queued);
    const launch = jest.fn(async (_r: LaunchRequest) => null);
    const d = { ...t.d, launcher: { launch }, store: { putJson: jest.fn(async () => undefined) }, config: { BUCKET_NAME: 'b', TABLE_NAME: 't' } } as unknown as Deps;
    await startWorker(d, queued.runId, 'python', null);
    await startWorker(d, queued.runId, 'matlab', null);
    await startWorker(d, queued.runId, 'matlab', null, 'on-demand');
    expect(launch.mock.calls.map(([r]) => [r.env, r.instanceType, r.market])).toEqual([
      ['python', 'c7g.xlarge', 'on-demand'],
      ['matlab', 'c7g.xlarge', 'spot'],
      ['matlab', 'c7g.xlarge', 'on-demand'],
    ]);
  });

  it('fail stops workers, records the error, releases the lock and starts the next run', async () => {
    const t = deps(run('running'));
    await fail(t.d, 'x', { code: 'WorkerFailed', message: 'boom' });
    expect(t.stored()).toMatchObject({ status: 'failed', error: { code: 'WorkerFailed' } });
    expect(t.d.launcher.stop).toHaveBeenCalled();
    expect(t.repo.claimNext).toHaveBeenCalled();
  });

  it('cancel dequeues a queued run without stopping anything, refuses a finished one', async () => {
    const t = deps(run('queued'));
    expect((await cancel(t.d, 'x'))?.status).toBe('cancelled');
    expect(t.repo.dequeue).toHaveBeenCalled();
    expect(t.d.starter.stop).not.toHaveBeenCalled();
    await expect(cancel(deps(run('succeeded')).d, 'x')).rejects.toBeInstanceOf(NotCancellableError);
  });

  it('startNext starts nothing while runs are disabled, records the ARN, fails a run that cannot start', async () => {
    const off = deps(run('queued'), { runsEnabled: jest.fn(async () => false) });
    expect(await startNext(off.d)).toBeUndefined();
    expect(off.repo.claimNext).not.toHaveBeenCalled();

    const ok = deps(run('queued'), { claimNext: jest.fn().mockResolvedValueOnce('x').mockResolvedValue(undefined) });
    await startNext(ok.d);
    expect(ok.stored().executionArn).toBe('arn:exec');

    const broken = deps(run('queued'), { claimNext: jest.fn().mockResolvedValueOnce('x').mockResolvedValue(undefined) });
    (broken.d.starter.start as jest.Mock).mockRejectedValue(new Error('throttled'));
    await startNext(broken.d);
    expect(broken.stored()).toMatchObject({ status: 'failed', error: { code: 'StartFailed', message: 'throttled' } });
  });

  it('failOrphanedRuns (local API start): fails runs past the queue and the lock holder, leaves waiting runs, starts the next', async () => {
    const runs = new Map<string, Run>(
      (
        [
          ['starting', 'starting'],
          ['running', 'running'],
          ['waiting', 'queued'],
          ['claimed', 'queued'], // holds the lock: claimed, then the process died before Prepare
        ] as const
      ).map(([id, status]) => [id, { ...run(status), runId: id }]),
    );
    let lock: string | undefined = 'claimed';
    const repo = {
      activeRunIds: jest.fn(async () => ['starting', 'running', 'gone']),
      activeRunId: jest.fn(async () => lock),
      get: jest.fn(async (id: string) => runs.get(id)),
      update: jest.fn(async (id: string, change: (r: Run) => Run | undefined) => {
        const current = runs.get(id);
        const next = current && change(structuredClone(current));
        if (next) runs.set(id, next);
        return next ?? current;
      }),
      releaseLock: jest.fn(async (id: string) => (lock === id ? ((lock = undefined), true) : false)),
      claimNext: jest.fn(async () => undefined),
      runsEnabled: jest.fn(async () => true),
      dequeue: jest.fn(async () => undefined),
    };
    const d = { repo, launcher: { stop: jest.fn(async () => 0) }, log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } } as unknown as Deps;

    expect((await failOrphanedRuns(d)).sort()).toEqual(['claimed', 'running', 'starting']);
    expect([...runs].map(([id, r]) => [id, r.status, r.error?.code])).toEqual([
      ['starting', 'failed', 'Orphaned'],
      ['running', 'failed', 'Orphaned'],
      ['waiting', 'queued', undefined],
      ['claimed', 'failed', 'Orphaned'],
    ]);
    expect(repo.dequeue).toHaveBeenCalledTimes(1); // the claimed run only
    expect(d.launcher.stop).toHaveBeenCalledWith('starting');
    expect(lock).toBeUndefined();
    expect(repo.claimNext).toHaveBeenCalled(); // the waiting run can start now

    // a restart with nothing left active touches no run
    repo.update.mockClear();
    repo.activeRunIds.mockResolvedValue([]);
    expect(await failOrphanedRuns(d)).toEqual([]);
    expect(repo.update).not.toHaveBeenCalled();
  });
});
