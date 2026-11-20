import { commonEnvSchema, loadConfig } from '@ks/config';
import { createStores, type Stores } from '@ks/persistence';
import { instancesStep } from './instance-step';

let stores: Stores | undefined;

/** Step Functions state `Instances` (PLAN §7). Input `{runId}` → `{runId, instancesKey}`. */
export async function handler(event: { runId: string }): Promise<{ runId: string; instancesKey: string }> {
  stores ??= createStores(loadConfig(commonEnvSchema));
  return instancesStep(stores, event.runId);
}
