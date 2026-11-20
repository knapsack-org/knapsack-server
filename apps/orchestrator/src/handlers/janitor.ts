import { PublishCommand, SNSClient } from '@aws-sdk/client-sns';
import { lambdaDeps } from './lambda-deps';

let sns: SNSClient | undefined;

/** Every 15 min (P3): terminate `Project=knapsack` worker VMs older than MAX_VM_AGE_MINUTES (45), tell ALERT_TOPIC_ARN. */
export const handler = async () => {
  const d = lambdaDeps();
  const terminated = await d.launcher.stopOlderThan(d.config.MAX_VM_AGE_MINUTES * 60_000);
  if (terminated) {
    d.log.warn('janitor terminated old worker VMs', { terminated });
    if (d.config.ALERT_TOPIC_ARN) {
      sns ??= new SNSClient({ region: d.config.AWS_REGION });
      await sns.send(
        new PublishCommand({
          TopicArn: d.config.ALERT_TOPIC_ARN,
          Subject: 'knapsack janitor terminated worker VMs',
          Message: `${terminated} knapsack worker VM(s) ran longer than ${d.config.MAX_VM_AGE_MINUTES} min and were terminated.`,
        }),
      );
    }
  }
  return { terminated };
};
