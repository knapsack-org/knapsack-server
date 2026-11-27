import { DescribeInstancesCommand, EC2Client, RunInstancesCommand, TerminateInstancesCommand } from '@aws-sdk/client-ec2';
import { mockClient } from 'aws-sdk-client-mock';
import { shouldEngage } from './handlers/cost-guard';
import { DockerLauncher, Ec2Launcher } from './launchers';

const ec2 = mockClient(EC2Client);
const launcher = new Ec2Launcher(ec2 as unknown as EC2Client, { launchTemplates: { matlab: 'lt-m', python: 'lt-p' }, subnetIds: ['subnet-1'] });
const request = { runId: 'RUN1', env: 'python', jobUri: 's3://b/runs/RUN1/python/job.json', market: 'spot' } as const;
const capacityError = () => Object.assign(new Error('no capacity'), { name: 'InsufficientInstanceCapacity' });

describe('Ec2Launcher', () => {
  beforeEach(() => ec2.reset());

  it('launches one-time Spot with the env template and run tags', async () => {
    ec2.on(RunInstancesCommand).resolves({ Instances: [{ InstanceId: 'i-1', InstanceType: 'c7g.xlarge' }] });
    expect(await launcher.launch(request)).toEqual({ instanceId: 'i-1', type: 'c7g.xlarge', market: 'spot' });
    const input = ec2.commandCalls(RunInstancesCommand)[0].args[0].input;
    expect(input.LaunchTemplate?.LaunchTemplateName).toBe('lt-p');
    expect(input.InstanceMarketOptions?.MarketType).toBe('spot');
    expect(input.InstanceType).toBeUndefined(); // the template's type
    expect(input.TagSpecifications?.[0].Tags).toEqual(expect.arrayContaining([{ Key: 'knapsack:run', Value: 'RUN1' }, { Key: 'knapsack:job', Value: request.jobUri }]));
  });

  it('overrides the template type with the run computer (ADR 0029)', async () => {
    ec2.on(RunInstancesCommand).resolves({ Instances: [{ InstanceId: 'i-5', InstanceType: 'c7g.4xlarge' }] });
    expect(await launcher.launch({ ...request, instanceType: 'c7g.4xlarge' })).toEqual({ instanceId: 'i-5', type: 'c7g.4xlarge', market: 'spot' });
    expect(ec2.commandCalls(RunInstancesCommand)[0].args[0].input.InstanceType).toBe('c7g.4xlarge');
  });

  it('falls back to on-demand on Spot capacity errors only', async () => {
    ec2.on(RunInstancesCommand).rejectsOnce(capacityError()).resolves({ Instances: [{ InstanceId: 'i-2', InstanceType: 'c7g.xlarge' }] });
    expect(await launcher.launch(request)).toMatchObject({ instanceId: 'i-2', market: 'on-demand' });
    expect(ec2.commandCalls(RunInstancesCommand)[1].args[0].input.InstanceMarketOptions).toBeUndefined();
    ec2.reset();
    ec2.on(RunInstancesCommand).rejects(Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }));
    await expect(launcher.launch(request)).rejects.toThrow('denied');
    expect(ec2.commandCalls(RunInstancesCommand)).toHaveLength(1);
  });

  it('tries Spot in every subnet before on-demand', async () => {
    const two = new Ec2Launcher(ec2 as unknown as EC2Client, { launchTemplates: { matlab: 'lt-m', python: 'lt-p' }, subnetIds: ['subnet-1', 'subnet-2'] });
    ec2.on(RunInstancesCommand).rejectsOnce(capacityError()).resolvesOnce({ Instances: [{ InstanceId: 'i-3', InstanceType: 'c7g.xlarge' }] });
    expect(await two.launch(request)).toMatchObject({ instanceId: 'i-3', market: 'spot' });
    expect(ec2.commandCalls(RunInstancesCommand).map((c) => c.args[0].input.SubnetId)).toEqual(['subnet-1', 'subnet-2']);
    ec2.reset();
    ec2.on(RunInstancesCommand).rejectsOnce(capacityError()).rejectsOnce(capacityError()).resolves({ Instances: [{ InstanceId: 'i-4' }] });
    expect(await two.launch(request)).toMatchObject({ instanceId: 'i-4', market: 'on-demand' });
    expect(ec2.commandCalls(RunInstancesCommand).map((c) => c.args[0].input.SubnetId)).toEqual(['subnet-1', 'subnet-2', 'subnet-1']);
  });

  it('terminates the run VMs and old VMs', async () => {
    const old = new Date(Date.now() - 50 * 60_000);
    ec2.on(DescribeInstancesCommand).resolves({ Reservations: [{ Instances: [{ InstanceId: 'i-old', LaunchTime: old }, { InstanceId: 'i-new', LaunchTime: new Date() }] }] });
    ec2.on(TerminateInstancesCommand).resolves({});
    expect(await launcher.stop('RUN1')).toBe(2);
    expect(await launcher.stopOlderThan(45 * 60_000)).toBe(1);
    expect(ec2.commandCalls(TerminateInstancesCommand)[1].args[0].input.InstanceIds).toEqual(['i-old']);
    expect(ec2.commandCalls(DescribeInstancesCommand)[0].args[0].input.Filters).toContainEqual({ Name: 'tag:knapsack:run', Values: ['RUN1'] });
  });
});

describe('DockerLauncher', () => {
  it('runs the env image with run labels and env, and kills by label', async () => {
    const calls: string[][] = [];
    const docker = async (args: string[]) => (calls.push(args), args[0] === 'ps' ? 'abc\ndef\n' : '');
    const local = new DockerLauncher({ images: { matlab: 'm:local', python: 'p:local' }, env: { S3_ENDPOINT: 'http://host.docker.internal:9100' }, extraArgs: ['--cpus', '2'] }, docker);
    expect(await local.launch(request)).toBeNull();
    expect(calls[0]).toEqual(expect.arrayContaining(['run', '--rm', 'knapsack.run=RUN1', 'JOB_URI=' + request.jobUri, 'S3_ENDPOINT=http://host.docker.internal:9100', '--cpus']));
    expect(calls[0].at(-1)).toBe('p:local');
    expect(await local.stop('RUN1')).toBe(2);
    expect(calls.at(-1)).toEqual(['kill', 'abc', 'def']);
  });
});

describe('cost-guard', () => {
  it('ignores forecast alerts only', () => {
    expect(shouldEngage('Alert Type: FORECASTED')).toBe(false);
    expect(shouldEngage('Alert Type: ACTUAL')).toBe(true);
    expect(shouldEngage(undefined)).toBe(true);
  });
});
