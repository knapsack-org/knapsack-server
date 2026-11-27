import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DescribeInstancesCommand, RunInstancesCommand, TerminateInstancesCommand, type _InstanceType, type EC2Client, type Filter } from '@aws-sdk/client-ec2';
import type { Environment, Vm } from '@ks/contracts';

export interface LaunchRequest {
  runId: string;
  env: Environment;
  /** `s3://<bucket>/runs/<runId>/<env>/job.json` (PLAN §4). */
  jobUri: string;
  market: Vm['market'];
  /** EC2 type overriding the launch template's (ADR 0029); local launchers ignore it. */
  instanceType?: string;
}

/** Starts one worker per (run, env) and stops them (PLAN §6 ports). */
export interface WorkerLauncher {
  /** The VM, or null for a local container. */
  launch(request: LaunchRequest): Promise<Vm | null>;
  /** Stop every worker of the run (or of one env). */
  stop(runId: string, env?: Environment): Promise<number>;
  /** Stop workers older than `maxAgeMs` (janitor); count stopped. */
  stopOlderThan(maxAgeMs: number): Promise<number>;
}

/** Synchronous Spot capacity errors that fall back to on-demand (PLAN §6, §17). */
export const SPOT_FALLBACK_ERRORS = new Set(['InsufficientInstanceCapacity', 'SpotMaxPriceTooLow', 'MaxSpotInstanceCountExceeded']);
const errorCode = (err: unknown) => (err as { name?: string; Code?: string }).Code ?? (err as { name?: string }).name ?? '';

export interface Ec2LauncherOptions {
  launchTemplates: Record<Environment, string>;
  subnetIds: string[];
}

/** EC2 worker VMs from the launch templates (P2): one-time Spot, on-demand fallback, `Project=knapsack` tags. */
export class Ec2Launcher implements WorkerLauncher {
  constructor(
    private readonly ec2: EC2Client,
    private readonly options: Ec2LauncherOptions,
  ) {}

  async launch(request: LaunchRequest): Promise<Vm> {
    const subnets = this.options.subnetIds.length ? this.options.subnetIds : [undefined];
    if (request.market === 'spot') {
      // Spot capacity differs per availability zone: try every subnet before paying on-demand.
      for (const subnet of subnets) {
        try {
          return await this.run(request, 'spot', subnet);
        } catch (err) {
          if (!SPOT_FALLBACK_ERRORS.has(errorCode(err))) throw err;
        }
      }
    }
    return this.run(request, 'on-demand', subnets[0]);
  }

  private async run(request: LaunchRequest, market: Vm['market'], subnet: string | undefined): Promise<Vm> {
    // The user-data reads JOB_URI from the `knapsack:job` tag through IMDS (launch template: instance_metadata_tags).
    const tags = [
      { Key: 'Project', Value: 'knapsack' },
      { Key: 'knapsack:run', Value: request.runId },
      { Key: 'knapsack:env', Value: request.env },
      { Key: 'knapsack:job', Value: request.jobUri },
    ];
    const res = await this.ec2.send(
      new RunInstancesCommand({
        MinCount: 1,
        MaxCount: 1,
        LaunchTemplate: { LaunchTemplateName: this.options.launchTemplates[request.env], Version: '$Latest' },
        ...(request.instanceType ? { InstanceType: request.instanceType as _InstanceType } : {}),
        ...(subnet ? { SubnetId: subnet } : {}),
        ...(market === 'spot' ? { InstanceMarketOptions: { MarketType: 'spot', SpotOptions: { SpotInstanceType: 'one-time', InstanceInterruptionBehavior: 'terminate' } } } : {}),
        TagSpecifications: [
          { ResourceType: 'instance', Tags: tags },
          { ResourceType: 'volume', Tags: tags.slice(0, 3) },
        ],
      }),
    );
    const instance = res.Instances?.[0];
    if (!instance?.InstanceId) throw new Error('RunInstances returned no instance');
    return { instanceId: instance.InstanceId, type: instance.InstanceType ?? 'unknown', market };
  }

  private async find(filters: Filter[]): Promise<{ id: string; launched: number }[]> {
    const res = await this.ec2.send(
      new DescribeInstancesCommand({ Filters: [{ Name: 'tag:Project', Values: ['knapsack'] }, { Name: 'instance-state-name', Values: ['pending', 'running'] }, ...filters] }),
    );
    return (res.Reservations ?? []).flatMap((r) => r.Instances ?? []).map((i) => ({ id: i.InstanceId!, launched: i.LaunchTime?.getTime() ?? 0 }));
  }

  private async terminate(ids: string[]): Promise<number> {
    if (ids.length) await this.ec2.send(new TerminateInstancesCommand({ InstanceIds: ids }));
    return ids.length;
  }

  async stop(runId: string, env?: Environment): Promise<number> {
    const found = await this.find([{ Name: 'tag:knapsack:run', Values: [runId] }, ...(env ? [{ Name: 'tag:knapsack:env', Values: [env] }] : [])]);
    return this.terminate(found.map((i) => i.id));
  }

  async stopOlderThan(maxAgeMs: number): Promise<number> {
    const cutoff = Date.now() - maxAgeMs;
    return this.terminate((await this.find([])).filter((i) => i.launched < cutoff).map((i) => i.id));
  }
}

export type DockerExec = (args: string[]) => Promise<string>;
const run = promisify(execFile);
export const dockerCli: DockerExec = async (args) => (await run('docker', args, { windowsHide: true })).stdout;

export interface DockerLauncherOptions {
  images: Record<Environment, string>;
  /** Env vars for the container (endpoints as seen from inside Docker, credentials). */
  env: Record<string, string>;
  extraArgs: string[];
}

/** Local worker: `docker run -d --rm --label knapsack.run=<id>` of the same image (PLAN §2 local mapping). */
export class DockerLauncher implements WorkerLauncher {
  constructor(
    private readonly options: DockerLauncherOptions,
    private readonly docker: DockerExec = dockerCli,
  ) {}

  async launch(request: LaunchRequest): Promise<null> {
    const env = { ...this.options.env, JOB_URI: request.jobUri };
    await this.docker([
      'run',
      '-d',
      '--rm',
      '--label',
      'knapsack=worker',
      '--label',
      `knapsack.run=${request.runId}`,
      '--label',
      `knapsack.env=${request.env}`,
      '--add-host',
      'host.docker.internal:host-gateway',
      ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
      ...this.options.extraArgs,
      this.options.images[request.env],
    ]);
    return null;
  }

  private async kill(filters: string[]): Promise<number> {
    const ids = (await this.docker(['ps', '-q', ...filters.flatMap((f) => ['--filter', f])])).split(/\s+/).filter(Boolean);
    if (ids.length) await this.docker(['kill', ...ids]);
    return ids.length;
  }

  stop(runId: string, env?: Environment): Promise<number> {
    return this.kill([`label=knapsack.run=${runId}`, ...(env ? [`label=knapsack.env=${env}`] : [])]);
  }

  /** shortcut: local containers are killed per run only; the janitor matters on AWS. */
  async stopOlderThan(): Promise<number> {
    return 0;
  }
}
