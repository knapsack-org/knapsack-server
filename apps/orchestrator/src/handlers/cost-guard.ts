import type { SNSEvent } from 'aws-lambda';
import type { Deps } from '../steps';
import { fail } from '../steps';
import { lambdaDeps } from './lambda-deps';

/** Budget notifications are plain text; an explicit FORECASTED alert is ignored, anything else engages (NB cost-guard). */
export const shouldEngage = (message: string | undefined): boolean => !/Alert Type:\s*FORECASTED/i.test(message ?? '');

/** Kill switch (Q10): runs off, stop the active execution, terminate every worker VM. Queued runs stay queued. */
export async function engageKillSwitch(d: Deps): Promise<{ stoppedRun: string | null; terminated: number }> {
  await d.repo.setRunsEnabled(false);
  const active = await d.repo.activeRunId();
  const run = active ? await d.repo.get(active) : undefined;
  if (run) {
    await d.starter.stop(run).catch((err: unknown) => d.log.error('could not stop the execution', { runId: run.runId, error: err as Error }));
    await fail(d, run.runId, { code: 'CostGuard', message: 'stopped by the budget kill switch' });
  }
  const terminated = await d.launcher.stopOlderThan(0);
  d.log.error('KILL SWITCH ENGAGED: runs disabled, executions stopped, worker VMs terminated', { stoppedRun: run?.runId ?? null, terminated });
  return { stoppedRun: run?.runId ?? null, terminated };
}

/** SNS `knapsack-cost-kill` subscriber (PLAN §6, copy of NB apps/cost-guard shape). */
export async function handler(event: SNSEvent): Promise<{ skipped: true } | Awaited<ReturnType<typeof engageKillSwitch>>> {
  if (!(event.Records ?? []).some((r) => shouldEngage(r.Sns?.Message))) return { skipped: true };
  return engageKillSwitch(lambdaDeps());
}
