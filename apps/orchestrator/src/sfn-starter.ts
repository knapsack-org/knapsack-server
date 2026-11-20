import { StartExecutionCommand, StopExecutionCommand, type SFNClient } from '@aws-sdk/client-sfn';
import type { Run } from '@ks/contracts';
import type { RunStarter } from './steps';

/** Step Functions `knapsack-run` (PLAN §7): execution name = runId, input `{runId, envs}`. */
export class SfnStarter implements RunStarter {
  constructor(
    private readonly sfn: SFNClient,
    private readonly stateMachineArn: string,
    private readonly runs: { get(runId: string): Promise<Run | undefined> },
  ) {}

  async start(runId: string): Promise<string> {
    const run = await this.runs.get(runId);
    const res = await this.sfn.send(
      new StartExecutionCommand({ stateMachineArn: this.stateMachineArn, name: runId, input: JSON.stringify({ runId, envs: run?.request.environments ?? [] }) }),
    );
    return res.executionArn!;
  }

  async stop(run: Run): Promise<void> {
    if (run.executionArn) await this.sfn.send(new StopExecutionCommand({ executionArn: run.executionArn, error: 'Cancelled', cause: 'cancelled by the user' }));
  }
}
