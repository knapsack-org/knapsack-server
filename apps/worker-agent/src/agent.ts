import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { GetObjectCommand, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { ConditionalCheckFailedException, UpdateItemCommand, type AttributeValue, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendTaskFailureCommand, SendTaskHeartbeatCommand, SendTaskSuccessCommand, type SFNClient } from '@aws-sdk/client-sfn';
import { instanceSetSchema, keys, rawFileSchema, s3Keys, workerJobSchema, type EnvState, type WorkerJob, type WorkerResult } from '@ks/contracts';
import type { Imds } from './imds';
import { ProgressTracker, splitShards } from './progress';

/** Files of one benchmark process: the run request, its shard of instances, its output folder. */
export interface ShardFiles {
  request: string;
  instances: string;
  out: string;
}

export interface Command {
  cmd: string;
  args: string[];
  cwd?: string;
}

export interface AgentDeps {
  s3: S3Client;
  ddb: DynamoDBClient;
  sfn: SFNClient;
  /** The language process for one shard (main.ts: python or octave-cli). */
  command: (files: ShardFiles) => Command;
  workDir: string;
  cpus: number;
  /** Used only on EC2 (job with a task token): VM identity and the spot interruption notice. */
  imds: Imds;
  heartbeatMs?: number;
  spotPollMs?: number;
  progressMs?: number;
  log?: (line: string) => void;
}

export class WorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

type Value = string | number | boolean | null | { [key: string]: Value };
const attr = (v: Value): AttributeValue =>
  v === null
    ? { NULL: true }
    : typeof v === 'number'
      ? { N: String(v) }
      : typeof v === 'string'
        ? { S: v }
        : typeof v === 'boolean'
          ? { BOOL: v }
          : { M: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, attr(x)])) };

const parseS3Uri = (uri: string) => {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) throw new WorkerError('Worker.BadJob', `not an s3:// URI: ${uri}`);
  return { bucket: m[1], key: m[2] };
};

async function getJson(s3: S3Client, bucket: string, key: string): Promise<unknown> {
  const res = await s3.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
  const body = Buffer.from((await res.Body?.transformToByteArray()) ?? []);
  // instance sets may be stored gzipped (runs/<id>/instances.json.gz)
  return JSON.parse((body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body) : body).toString('utf8'));
}

/**
 * Run one worker job (PLAN §6): fetch the job and its instances, run one language process per shard, write the
 * progress to DynamoDB (≤ 1 update/s), upload `raw-<k>.json`, then report to Step Functions (task token) or, locally,
 * through `envs.<env>.state`. Every write follows the rules in libs/contracts/src/worker.ts.
 */
export async function runJob(jobUri: string, deps: AgentDeps): Promise<WorkerResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { bucket, key } = parseS3Uri(jobUri);
  const job = workerJobSchema.parse(await getJson(deps.s3, bucket, key));
  const children: ChildProcess[] = [];
  const timers: NodeJS.Timeout[] = [];
  try {
    return await execute(job, deps, log, children, timers);
  } catch (e) {
    const err = e instanceof WorkerError ? e : new WorkerError('Worker.Failed', e instanceof Error ? e.message : String(e));
    for (const child of children) child.kill('SIGKILL');
    await updateEnv(deps.ddb, job, { state: 'failed' }).catch((x) => log(`progress write failed: ${x}`));
    if (job.taskToken) {
      await deps.sfn.send(new SendTaskFailureCommand({ taskToken: job.taskToken, error: err.code, cause: err.message.slice(0, 32_000) }));
    }
    throw err;
  } finally {
    for (const t of timers) clearInterval(t);
  }
}

async function execute(job: WorkerJob, deps: AgentDeps, log: (line: string) => void, children: ChildProcess[], timers: NodeJS.Timeout[]): Promise<WorkerResult> {
  const set = instanceSetSchema.parse(await getJson(deps.s3, job.bucket, job.instancesKey));
  const processes = Math.min(job.processes ?? deps.cpus, set.instances.length);
  const onAws = job.taskToken !== null;
  const vm = onAws ? await deps.imds.vm() : null;

  let interrupt: (e: WorkerError) => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => (interrupt = reject));
  interrupted.catch(() => undefined); // a notice before the race below must not be an unhandled rejection
  if (onAws) {
    const token = job.taskToken as string;
    timers.push(setInterval(() => void deps.sfn.send(new SendTaskHeartbeatCommand({ taskToken: token })).catch((e) => log(`heartbeat failed: ${e}`)), deps.heartbeatMs ?? 60_000));
    timers.push(
      setInterval(() => {
        deps.imds.get('spot/instance-action').then(
          (notice) => notice && interrupt(new WorkerError('Spot.Interrupted', `spot interruption notice: ${notice}`)),
          (e) => log(`spot check failed: ${e}`),
        );
      }, deps.spotPollMs ?? 5_000),
    );
  }

  const tracker = new ProgressTracker(set.instances.length, processes);
  await updateEnv(deps.ddb, job, {
    state: 'running',
    vm,
    processes,
    instancesDone: 0,
    instancesTotal: set.instances.length,
    currentAlgorithm: null,
    startedAt: new Date().toISOString(),
    etaSeconds: null,
  }, true);
  await markRunning(deps.ddb, job);

  const dir = join(deps.workDir, `knapsack-${job.runId}-${job.env}`);
  await mkdir(dir, { recursive: true });
  const request = join(dir, 'req.json');
  await writeFile(request, JSON.stringify(job.request));
  const shards = splitShards(set.instances, processes);
  const files = await Promise.all(
    shards.map(async (instances, k) => {
      const f = { request, instances: join(dir, `shard-${k}.json`), out: join(dir, `out-${k}`) };
      await writeFile(f.instances, JSON.stringify({ ...set, instances }));
      return f;
    }),
  );

  // progress: at most one UpdateItem per progressMs, the last state always written
  const progressMs = deps.progressMs ?? 1_000;
  let timer: NodeJS.Timeout | null = null;
  let last = 0;
  let writes: Promise<void> = Promise.resolve();
  const write = () => {
    timer = null;
    last = Date.now();
    const fields = { instancesDone: tracker.instancesDone, currentAlgorithm: tracker.currentAlgorithm, etaSeconds: tracker.etaSeconds };
    writes = writes.then(() => updateEnv(deps.ddb, job, fields)).catch((e) => log(`progress write failed: ${e}`));
  };
  const changed = () => {
    timer ??= setTimeout(write, Math.max(0, last + progressMs - Date.now()));
  };

  const started = Date.now();
  await Promise.race([interrupted, Promise.all(files.map((f, k) => runShard(k, deps.command(f), tracker, changed, log, children)))]);
  if (timer) clearTimeout(timer);
  write();
  await writes;
  log(`${job.env}: ${set.instances.length} instance(s) in ${((Date.now() - started) / 1000).toFixed(1)} s with ${processes} process(es)`);

  await updateEnv(deps.ddb, job, { state: 'uploading' });
  const rawKeys = await Promise.all(
    files.map(async (f, k) => {
      const body = await readFile(join(f.out, 'raw.json'));
      const raw = rawFileSchema.safeParse(JSON.parse(body.toString('utf8')));
      if (!raw.success) throw new WorkerError('Worker.BadOutput', `shard ${k}: raw.json does not match knapsack-raw v1: ${raw.error.message.slice(0, 2000)}`);
      const rawKey = s3Keys.rawShard(job.runId, job.env, k);
      await deps.s3.send(new PutObjectCommand({ Bucket: job.bucket, Key: rawKey, Body: body, ContentType: 'application/json' }));
      return rawKey;
    }),
  );
  const result: WorkerResult = { rawKeys, processes, vcpus: deps.cpus, vm };
  await updateEnv(deps.ddb, job, { state: 'done' });
  if (job.taskToken) await deps.sfn.send(new SendTaskSuccessCommand({ taskToken: job.taskToken, output: JSON.stringify(result) }));
  return result;
}

function runShard(k: number, { cmd, args, cwd }: Command, tracker: ProgressTracker, changed: () => void, log: (line: string) => void, children: ChildProcess[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child);
    const tail: string[] = [];
    createInterface({ input: child.stdout }).on('line', (line) => (tracker.line(k, line) ? changed() : log(`[${k}] ${line}`)));
    createInterface({ input: child.stderr }).on('line', (line) => {
      log(`[${k}] ${line}`);
      tail.push(line);
      if (tail.length > 20) tail.shift();
    });
    child.on('error', (e) => reject(new WorkerError('Worker.ProcessFailed', `shard ${k}: ${e.message}`)));
    child.on('close', (code, signal) => {
      if (code === 0) {
        tracker.exit(k);
        changed();
        resolve();
      } else {
        reject(new WorkerError('Worker.ProcessFailed', `shard ${k}: ${cmd} exited with ${signal ?? code}\n${tail.join('\n')}`));
      }
    });
  });
}

/** `SET envs.<env>.<field> = …` (or the whole `envs.<env>` map with WHOLE), always with `version = version + 1`. */
async function updateEnv(ddb: DynamoDBClient, job: WorkerJob, fields: Record<string, Value> & { state?: EnvState }, whole = false): Promise<void> {
  const names: Record<string, string> = { '#envs': 'envs', '#env': job.env, '#version': 'version' };
  const values: Record<string, AttributeValue> = { ':one': { N: '1' } };
  const sets = ['#version = #version + :one'];
  if (whole) {
    values[':env'] = attr(fields);
    sets.push('#envs.#env = :env');
  } else {
    Object.entries(fields).forEach(([name, value], i) => {
      names[`#f${i}`] = name;
      values[`:v${i}`] = attr(value);
      sets.push(`#envs.#env.#f${i} = :v${i}`);
    });
  }
  await ddb.send(
    new UpdateItemCommand({
      TableName: job.table,
      Key: { PK: { S: keys.runPk(job.runId) }, SK: { S: keys.META_SK } },
      UpdateExpression: `SET ${sets.join(', ')}`,
      ExpressionAttributeNames: names,
      ExpressionAttributeValues: values,
    }),
  );
}

/** `status = running` once the first environment starts; the other environment loses the race, which is fine. */
async function markRunning(ddb: DynamoDBClient, job: WorkerJob): Promise<void> {
  try {
    await ddb.send(
      new UpdateItemCommand({
        TableName: job.table,
        Key: { PK: { S: keys.runPk(job.runId) }, SK: { S: keys.META_SK } },
        UpdateExpression: 'SET #status = :running, #version = #version + :one',
        ConditionExpression: '#status = :starting',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: { ':running': { S: 'running' }, ':starting': { S: 'starting' }, ':one': { N: '1' } },
      }),
    );
  } catch (e) {
    if (!(e instanceof ConditionalCheckFailedException)) throw e;
  }
}
