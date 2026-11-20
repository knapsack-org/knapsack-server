import { prepare } from '../steps';
import { lambdaDeps } from './lambda-deps';

/** State `Prepare` (PLAN §7). `{runId}` → `{runId, envs}`. */
export const handler = (event: { runId: string }) => prepare(lambdaDeps(), event.runId);
