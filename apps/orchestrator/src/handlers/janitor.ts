import { lambdaDeps } from './lambda-deps';

/** Every 15 min (P3): terminate `Project=knapsack` worker VMs older than MAX_VM_AGE_MINUTES (45). */
export const handler = async () => {
  const d = lambdaDeps();
  const terminated = await d.launcher.stopOlderThan(d.config.MAX_VM_AGE_MINUTES * 60_000);
  if (terminated) d.log.warn('janitor terminated old worker VMs', { terminated });
  return { terminated };
};
