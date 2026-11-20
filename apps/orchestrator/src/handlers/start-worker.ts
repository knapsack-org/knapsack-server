import type { Environment, Vm } from '@ks/contracts';
import { startWorker } from '../steps';
import { lambdaDeps } from './lambda-deps';

/**
 * State `StartWorker` (.waitForTaskToken, PLAN §7). `{runId, env, taskToken, market?}`; the retry after
 * `Spot.Interrupted` / `States.HeartbeatTimeout` passes `market: "on-demand"`.
 */
export const handler = async (event: { runId: string; env: Environment; taskToken: string; market?: Vm['market'] }) => ({
  vm: await startWorker(lambdaDeps(), event.runId, event.env, event.taskToken, event.market ?? 'spot'),
});
