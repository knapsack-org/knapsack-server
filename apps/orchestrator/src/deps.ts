import { EC2Client } from '@aws-sdk/client-ec2';
import { SFNClient } from '@aws-sdk/client-sfn';
import type { OrchestratorEnv } from '@ks/config';
import { Logger } from '@aws-lambda-powertools/logger';
import { createStores } from '@ks/persistence';
import { codeInfo } from '../../output/src/handler';
import { DockerLauncher, Ec2Launcher, type WorkerLauncher } from './launchers';
import { LocalRunner } from './local-runner';
import { SfnStarter } from './sfn-starter';
import type { Deps } from './steps';

/** Endpoints as a container sees the host (DockerLauncher adds host.docker.internal on Linux too). */
const fromContainer = (url?: string) => url?.replace(/\/\/(localhost|127\.0\.0\.1)\b/, '//host.docker.internal');

function createLauncher(config: OrchestratorEnv): WorkerLauncher {
  if (config.LAUNCHER === 'ec2') {
    return new Ec2Launcher(new EC2Client({ region: config.AWS_REGION }), {
      launchTemplates: { matlab: config.LAUNCH_TEMPLATE_MATLAB, python: config.LAUNCH_TEMPLATE_PYTHON },
      subnetIds: config.SUBNET_IDS.split(',').filter(Boolean),
    });
  }
  const env: Record<string, string> = { AWS_REGION: config.AWS_REGION };
  const ddb = fromContainer(config.DYNAMODB_ENDPOINT);
  const s3 = fromContainer(config.S3_ENDPOINT);
  if (ddb) env.DYNAMODB_ENDPOINT = ddb;
  // Local MinIO default account (docker-compose.yml); DynamoDB Local accepts any key.
  if (s3) Object.assign(env, { S3_ENDPOINT: s3, AWS_ACCESS_KEY_ID: 'minioadmin', AWS_SECRET_ACCESS_KEY: 'minioadmin' });
  return new DockerLauncher({
    images: { matlab: config.WORKER_IMAGE_MATLAB, python: config.WORKER_IMAGE_PYTHON },
    env,
    extraArgs: config.DOCKER_RUN_ARGS.split(' ').filter(Boolean),
  });
}

/** Dependencies of the orchestrator steps. `local` = in-process LocalRunner instead of Step Functions (dev:api, e2e). */
export function createDeps(config: OrchestratorEnv, options: { local: boolean; launcher?: WorkerLauncher; pollMs?: number }): Deps {
  const stores = createStores(config);
  const logger = new Logger({ serviceName: 'orchestrator', logLevel: config.LOG_LEVEL });
  let starter: Deps['starter'];
  if (options.local) starter = new LocalRunner({ code: codeInfo(config), pollMs: options.pollMs });
  else {
    if (!config.STATE_MACHINE_ARN) throw new Error('STATE_MACHINE_ARN is required unless LOCAL=1');
    starter = new SfnStarter(new SFNClient({ region: config.AWS_REGION }), config.STATE_MACHINE_ARN, stores.repo);
  }
  const deps: Deps = { ...stores, config, launcher: options.launcher ?? createLauncher(config), starter, log: logger };
  if (starter instanceof LocalRunner) starter.deps = deps;
  return deps;
}
