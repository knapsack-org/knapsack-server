import { runRequestSchema, type Run } from '@ks/contracts';
import type { Stores } from '@ks/persistence';
import { RunCancelledError } from '../../orchestrator/src/steps';
import { formatRun } from './format-run';

describe('formatRun', () => {
  it('leaves a run cancelled during Output alone (no status change, no files)', async () => {
    const run: Run = {
      runId: '01JDZ8K6Q4N2M3P5R7S9T1V3W5',
      version: 3,
      status: 'cancelled',
      request: runRequestSchema.parse({}),
      createdAt: '2026-11-20T12:00:00.000Z',
      createdBy: 'u',
      phases: {},
      envs: {},
    };
    const update = jest.fn(async (_id: string, change: (r: Run) => Run | undefined) => change(structuredClone(run)) ?? run);
    const store = { getJson: jest.fn(), putGzip: jest.fn(), putJson: jest.fn() };
    const stores = { repo: { update }, store } as unknown as Stores;
    const code = { serverVersion: 't', region: 'local', benchmarkSha: {}, imageDigest: {} };
    await expect(formatRun(stores, code, run.runId, [])).rejects.toBeInstanceOf(RunCancelledError);
    expect(store.putGzip).not.toHaveBeenCalled();
    expect(update).toHaveBeenCalledTimes(1);
  });
});
