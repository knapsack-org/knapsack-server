import { runRequestSchema, USE_CASES, type Run } from '@ks/contracts';
import { cancel, fail, NotCancellableError, startNext, workerRequest, type Deps } from './steps';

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
});
