import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DynamoDBClient, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { SendTaskFailureCommand, SendTaskHeartbeatCommand, SendTaskSuccessCommand, SFNClient } from '@aws-sdk/client-sfn';
import { mockClient } from 'aws-sdk-client-mock';
import { runRequestSchema } from '@ks/contracts';
import { runJob, type AgentDeps } from './agent';
import { Imds } from './imds';

const RUN_ID = '01JDZ8K6Q4N2M3P5R7S9T1V3W5';
const JOB_URI = `s3://bucket-lane-a/runs/${RUN_ID}/python/job.json`;
const s3 = mockClient(S3Client);
const ddb = mockClient(DynamoDBClient);
const sfn = mockClient(SFNClient);

const instanceSet = {
  format: 'knapsack-instances',
  format_version: 1,
  instance_config: { seed: 2026, count: 3, min_items: 1, max_items: 1, max_coefficient: 100, capacity_ratio: 0.5 },
  instances: [1, 2, 3].map((id) => ({ id, family: 'uncorrelated', n: 1, capacity: 1, weights: [1], values: [1] })),
};

// knapsack-raw v1 with a dp result for each id (written by the fake process, and by "an earlier attempt").
function rawFile(instanceConfig: unknown, ids: number[]) {
  const cost = { repeats: 1, wall_time_s: 0, wall_time_min_s: 0, cpu_time_s: 0, working_memory_bytes: null, process_memory_before_bytes: null,
    process_memory_after_bytes: null, process_memory_delta_bytes: null, operations: null, operations_unit: 'x' };
  return { format: 'knapsack-raw', format_version: 1, project: 'knapsack-benchmark-python',
    created: '2026-11-20T12:00:00', environment: { interpreter: 'Python', version: '3.15.2', computer: 'test', process_memory_available: false },
    algorithms: [{ id: 'dp', label: 'DP', description: '', short_label: 'DP', exact: true, reference: true, config: { repeats: 1 } }],
    algorithm_schemas: { dp: { entry: {}, config: {}, details: {} } }, skipped_algorithms: [], reference_algorithm: 'dp', parameters: {},
    instance_config: instanceConfig, timing: { total_time_seconds: 0 },
    instances: ids.map((id) => ({ id, results: { dp: { algorithm: 'DP', exact: true, proven_optimal: true, value: 1,
      items: [1], weight: 1, feasible: true, cost, details: {} } } })) };
}

// Fake language process: argv = request, instances, out, mode (ok | fail | slow | wait); it logs the ids it ran.
const work = mkdtempSync(join(tmpdir(), 'agent-spec-'));
const fake = join(work, 'fake-benchmark.js');
writeFileSync(
  fake,
  `const fs = require('fs'), path = require('path');
const [request, instances, out, mode] = process.argv.slice(2);
if (mode === 'fail') { console.error('boom'); process.exit(3); }
const set = JSON.parse(fs.readFileSync(instances, 'utf8'));
JSON.parse(fs.readFileSync(request, 'utf8'));
fs.appendFileSync(path.join(path.dirname(path.dirname(out)), 'ran.txt'), set.instances.map((i) => i.id).join(',') + ';');
for (const i of set.instances) {
  console.log('@@progress ' + JSON.stringify({ instance: i.id, algorithm: 'dp', event: 'start' }));
  console.log('human line ' + i.id);
  console.log('@@progress ' + JSON.stringify({ instance: i.id, algorithm: 'dp', event: 'done' }));
}
setTimeout(() => {
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'raw.json'), JSON.stringify((${rawFile.toString()})(set.instance_config, set.instances.map((i) => i.id))));
}, mode === 'slow' ? 5000 : mode === 'wait' ? 150 : 0);
`,
);

function job(taskToken: string | null, earlier: Record<string, unknown> = {}) {
  const body = {
    runId: RUN_ID,
    env: 'python',
    request: runRequestSchema.parse({ environments: ['python'], instances: { count: 3 } }),
    instancesKey: 'instances/abc.json',
    processes: 2,
    taskToken,
    table: 'knapsack-lane-a',
    bucket: 'bucket-lane-a',
  };
  const objects: Record<string, unknown> = { [`runs/${RUN_ID}/python/job.json`]: body, 'instances/abc.json': instanceSet, ...earlier };
  s3.on(ListObjectsV2Command).resolves({ Contents: Object.keys(earlier).map((Key) => ({ Key })) });
  s3.on(GetObjectCommand).callsFake((input: { Key: string }) => ({ Body: { transformToByteArray: async () => Buffer.from(JSON.stringify(objects[input.Key])) } }));
}

async function fakeImds(spotNotice: boolean): Promise<{ server: Server; imds: Imds }> {
  const values: Record<string, string> = { 'instance-id': 'i-0abc', 'instance-type': 'c7g.xlarge', 'instance-life-cycle': 'spot' };
  if (spotNotice) values['spot/instance-action'] = '{"action":"terminate","time":"2026-11-20T12:02:00Z"}';
  const server = createServer((req, res) => {
    if (req.method === 'PUT' && req.url === '/latest/api/token') return res.end('token');
    const value = req.headers['x-aws-ec2-metadata-token'] === 'token' ? values[(req.url ?? '').replace('/latest/meta-data/', '')] : undefined;
    res.statusCode = value === undefined ? 404 : 200;
    res.end(value ?? '');
  }).listen(0);
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return { server, imds: new Imds(`http://127.0.0.1:${port}`) };
}

const deps = (mode: string, imds: Imds, workDir = mkdtempSync(join(work, 'run-'))): AgentDeps => ({
  s3: new S3Client({ region: 'eu-west-3' }),
  ddb: new DynamoDBClient({ region: 'eu-west-3' }),
  sfn: new SFNClient({ region: 'eu-west-3' }),
  command: (f) => ({ cmd: process.execPath, args: [fake, f.request, f.instances, f.out, mode] }),
  workDir,
  cpus: 8,
  imds,
  heartbeatMs: 20,
  spotPollMs: 20,
  progressMs: 10,
  log: () => undefined,
});

const updates = () => ddb.commandCalls(UpdateItemCommand).map((c) => c.args[0].input);
const states = () => updates().flatMap((u) => Object.entries(u.ExpressionAttributeNames ?? {}).filter(([, v]) => v === 'state').map(([k]) => u.ExpressionAttributeValues?.[`:v${k.slice(2)}`]?.S));

beforeEach(() => {
  s3.reset();
  ddb.reset();
  sfn.reset();
  s3.on(PutObjectCommand).resolves({});
  ddb.on(UpdateItemCommand).resolves({});
  sfn.resolves({});
});

describe('runJob', () => {
  it('local run: chunks over the processes, progress, one raw upload per chunk, then state done (no Step Functions)', async () => {
    job(null);
    const result = await runJob(JOB_URI, deps('ok', new Imds('http://127.0.0.1:9')));
    expect(result).toEqual({ rawKeys: [1, 2, 3].map((id) => `runs/${RUN_ID}/python/raw-${id}.json`), processes: 2, vcpus: expect.any(Number), vm: null });
    expect(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key).sort()).toEqual(result.rawKeys);
    const all = updates();
    expect(all.every((u) => u.UpdateExpression?.includes('#version = #version + :one'))).toBe(true);
    const start = all[0].ExpressionAttributeValues?.[':env']?.M;
    expect(start?.state.S).toBe('running');
    expect(start?.processes.N).toBe('2');
    expect(start?.instancesTotal.N).toBe('3');
    expect(all[1].ConditionExpression).toBe('#status = :starting');
    const done = all.map((u) => u.ExpressionAttributeValues?.[':v0']?.N).filter(Boolean);
    expect(done.at(-1)).toBe('3'); // instancesDone of the last progress write
    expect(states()).toEqual(['done']);
    expect(sfn.calls()).toHaveLength(0);
  });

  it("resume: instances in an earlier attempt's raw files are not run again, their keys are reported too", async () => {
    const earlierKey = `runs/${RUN_ID}/python/raw-2.json`;
    job(null, { [earlierKey]: rawFile(instanceSet.instance_config, [2]) });
    const workDir = mkdtempSync(join(work, 'run-'));
    const result = await runJob(JOB_URI, deps('ok', new Imds('http://127.0.0.1:9'), workDir));
    expect(readFileSync(join(workDir, 'ran.txt'), 'utf8').split(';').filter(Boolean).sort()).toEqual(['1', '3']);
    expect(result.rawKeys).toEqual([1, 2, 3].map((id) => `runs/${RUN_ID}/python/raw-${id}.json`));
    expect(s3.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key).sort()).toEqual([`runs/${RUN_ID}/python/raw-1.json`, `runs/${RUN_ID}/python/raw-3.json`]);
    const all = updates();
    expect(all[0].ExpressionAttributeValues?.[':env']?.M?.instancesDone.N).toBe('1');
    expect(all.map((u) => u.ExpressionAttributeValues?.[':v0']?.N).filter(Boolean).at(-1)).toBe('3');
  });

  it('resume: every instance already uploaded, nothing runs and all keys are reported', async () => {
    const keys = [1, 2, 3].map((id) => `runs/${RUN_ID}/python/raw-${id}.json`);
    job(null, Object.fromEntries(keys.map((k, i) => [k, rawFile(instanceSet.instance_config, [i + 1])])));
    const result = await runJob(JOB_URI, deps('fail', new Imds('http://127.0.0.1:9')));
    expect(result).toEqual({ rawKeys: keys, processes: 2, vcpus: expect.any(Number), vm: null });
    expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(states()).toEqual(['done']);
  });

  it('EC2 run: heartbeats, VM from IMDS, SendTaskSuccess with the raw keys', async () => {
    job('task-token');
    const { server, imds } = await fakeImds(false);
    try {
      const result = await runJob(JOB_URI, deps('wait', imds));
      expect(result.vm).toEqual({ instanceId: 'i-0abc', type: 'c7g.xlarge', market: 'spot' });
      expect(sfn.commandCalls(SendTaskHeartbeatCommand).length).toBeGreaterThanOrEqual(2);
      const success = sfn.commandCalls(SendTaskSuccessCommand)[0].args[0].input;
      expect(JSON.parse(success.output ?? '')).toEqual(result);
    } finally {
      server.close();
    }
  });

  it('spot notice: kills the processes and fails the task with Spot.Interrupted', async () => {
    job('task-token');
    const { server, imds } = await fakeImds(true);
    try {
      const t0 = Date.now();
      await expect(runJob(JOB_URI, deps('slow', imds))).rejects.toMatchObject({ code: 'Spot.Interrupted' });
      expect(Date.now() - t0).toBeLessThan(4000);
      expect(sfn.commandCalls(SendTaskFailureCommand)[0].args[0].input.error).toBe('Spot.Interrupted');
      expect(states().at(-1)).toBe('failed');
      expect(s3.commandCalls(PutObjectCommand)).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it('failure: a process exits non-zero, SendTaskFailure and state failed', async () => {
    job('task-token');
    const { server, imds } = await fakeImds(false);
    try {
      await expect(runJob(JOB_URI, deps('fail', imds))).rejects.toMatchObject({ code: 'Worker.ProcessFailed' });
      const failure = sfn.commandCalls(SendTaskFailureCommand)[0].args[0].input;
      expect([failure.error, failure.cause?.includes('boom')]).toEqual(['Worker.ProcessFailed', true]);
      expect(states().at(-1)).toBe('failed');
      expect(sfn.commandCalls(SendTaskSuccessCommand)).toHaveLength(0);
    } finally {
      server.close();
    }
  });

  it('job this build cannot parse (a newer request key): state failed and SendTaskFailure, so nothing waits for the timeout', async () => {
    const fetched = s3.on(GetObjectCommand);
    const body = {
      runId: RUN_ID,
      env: 'python',
      request: (({ instances, ...rest }) => ({ ...rest, instances: { ...instances, unknown_to_this_build: 1 } }))(runRequestSchema.parse({ environments: ['python'] })),
      instancesKey: 'instances/abc.json',
      processes: 2,
      taskToken: 'task-token',
      table: 'knapsack-lane-a',
      bucket: 'bucket-lane-a',
    };
    fetched.resolves({ Body: { transformToByteArray: async () => Buffer.from(JSON.stringify(body)) } } as never);
    await expect(runJob(JOB_URI, deps('ok', new Imds('http://127.0.0.1:9')))).rejects.toMatchObject({ code: 'Worker.BadJob' });
    expect(states()).toEqual(['failed']);
    expect(updates()[0]).toMatchObject({ TableName: 'knapsack-lane-a', ExpressionAttributeNames: { '#env': 'python' } });
    expect(sfn.commandCalls(SendTaskFailureCommand)[0].args[0].input.error).toBe('Worker.BadJob');

    // no run, env or table to report to: it only throws
    ddb.resetHistory();
    fetched.resolves({ Body: { transformToByteArray: async () => Buffer.from('{"nothing":true}') } } as never);
    await expect(runJob(JOB_URI, deps('ok', new Imds('http://127.0.0.1:9')))).rejects.toMatchObject({ code: 'Worker.BadJob' });
    expect(updates()).toHaveLength(0);
  });
});
