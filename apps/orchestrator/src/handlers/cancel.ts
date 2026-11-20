import { cancel } from '../steps';
import { lambdaDeps } from './lambda-deps';

/** Cancel a run (Q37): StopExecution + terminate its VMs. The API calls the same `cancel` in-process. */
export const handler = async (event: { runId: string }) => ({ status: (await cancel(lambdaDeps(), event.runId))?.status ?? null });
