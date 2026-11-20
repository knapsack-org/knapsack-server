import { finish } from '../steps';
import { lambdaDeps } from './lambda-deps';

/** State `Finish` (PLAN §7): status, phases, release the lock, start the oldest queued run. */
export const handler = async (event: { runId: string }) => {
  await finish(lambdaDeps(), event.runId);
  return { runId: event.runId };
};
