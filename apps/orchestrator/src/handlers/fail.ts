import { fail } from '../steps';
import { lambdaDeps } from './lambda-deps';

/** State `Fail` (Catch on every state, ResultPath `$.error` = `{Error, Cause}`). */
export const handler = async (event: { runId: string; error?: { Error?: string; Cause?: string } }) => {
  await fail(lambdaDeps(), event.runId, { code: event.error?.Error || 'Error', message: (event.error?.Cause ?? '').slice(0, 1000) });
  return { runId: event.runId };
};
