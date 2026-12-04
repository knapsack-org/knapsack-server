import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { gunzipSync } from 'node:zlib';
import { GetObjectCommand, ListObjectsV2Command, PutObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { ConditionalCheckFailedException, UpdateItemCommand, type AttributeValue, type DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SendTaskFailureCommand, SendTaskHeartbeatCommand, SendTaskSuccessCommand, type SFNClient } from '@aws-sdk/client-sfn';
import { instanceSetSchema, keys, rawFileSchema, s3Keys, workerJobSchema, type EnvState, type WorkerJob, type WorkerResult } from '@ks/contracts';
import type { Imds } from './imds';
import { ProgressTracker, splitChunks } from './progress';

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
 * Run one worker job (PLAN §6): fetch the job and its instances, skip the instances a previous attempt already
 * uploaded (Spot interruption, then on-demand), run the rest as chunks over the processes, upload each chunk's
 * `raw-<first instance id>.json` when it ends, write the progress to DynamoDB (≤ 1 update/s), then report to Step
 * Functions (task token) or, locally, through `envs.<env>.state`. Every write follows the rules in
 * libs/contracts/src/worker.ts.
 */
export async function runJob(jobUri: string, deps: AgentDeps): Promise<WorkerResult> {
  const log = deps.log ?? ((line: string) => console.log(line));
  const { bucket, key } = parseS3Uri(jobUri);
  const body = await getJson(deps.s3, bucket, key);
  const parsed = workerJobSchema.safeParse(body);
  if (!parsed.success) {
    // An image older or newer than the server (a request key it does not know): report it through the fields this
    // build still reads, or the LocalRunner and Step Functions would wait for the env until its timeout.
    const err = new WorkerError('Worker.BadJob', `job does not match this worker's schema: ${parsed.error.message.slice(0, 2000)}`);
    const target = jobTargetSchema.safeParse(body);
    if (target.success) await reportFailure(deps, target.data, err, log);
    throw err;
  }
  const job = parsed.data;
  const children: ChildProcess[] = [];
  const timers: NodeJS.Timeout[] = [];
  try {
    return await execute(job, deps, log, children, timers);
  } catch (e) {
    const err = e instanceof WorkerError ? e : new WorkerError('Worker.Failed', e instanceof Error ? e.message : String(e));
    for (const child of children) child.kill('SIGKILL');
    await reportFailure(deps, job, err, log);
    throw err;
  } finally {
    for (const t of timers) clearInterval(t);
  }
}

/** The fields of a job that say where to report (run, env, table, task token), whatever else the job holds. */
const jobTargetSchema = workerJobSchema.pick({ runId: true, env: true, table: true, taskToken: true }).loose();
type JobTarget = Pick<WorkerJob, 'runId' | 'env' | 'table' | 'taskToken'>;

/** Env state `failed` (the LocalRunner polls it), then SendTaskFailure when the job has a task token (Step Functions). */
async function reportFailure(deps: AgentDeps, target: JobTarget, err: WorkerError, log: (line: string) => void): Promise<void> {
  await updateEnv(deps.ddb, target, { state: 'failed' }).catch((x) => log(`progress write failed: ${x}`));
  if (target.taskToken) {
    await deps.sfn.send(new SendTaskFailureCommand({ taskToken: target.taskToken, error: err.code, cause: err.message.slice(0, 32_000) }));
  }
}

async function execute(job: WorkerJob, deps: AgentDeps, log: (line: string) => void, children: ChildProcess[], timers: NodeJS.Timeout[]): Promise<WorkerResult> {
  const set = instanceSetSchema.parse(await getJson(deps.s3, job.bucket, job.instancesKey));
  const processes = Math.min(job.processes ?? deps.cpus, set.instances.length);
  const finished = await finishedRaws(deps.s3, job);
  const remaining = set.instances.filter((i) => !finished.ids.has(i.id));
  if (finished.keys.length) log(`${job.env}: resuming, ${finished.ids.size} instance(s) already in ${finished.keys.length} raw file(s)`);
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

  const chunks = splitChunks(remaining, processes);
  const slots = Math.min(processes, chunks.length);
  const tracker = new ProgressTracker(remaining.length, Math.max(1, slots));
  await updateEnv(deps.ddb, job, {
    state: 'running',
    vm,
    processes,
    instancesDone: finished.ids.size,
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

  // progress: at most one UpdateItem per progressMs, the last state always written
  const progressMs = deps.progressMs ?? 1_000;
  let timer: NodeJS.Timeout | null = null;
  let last = 0;
  let writes: Promise<void> = Promise.resolve();
  const write = () => {
    timer = null;
    last = Date.now();
    const fields = { instancesDone: finished.ids.size + tracker.instancesDone, currentAlgorithm: tracker.currentAlgorithm, etaSeconds: tracker.etaSeconds };
    writes = writes.then(() => updateEnv(deps.ddb, job, fields)).catch((e) => log(`progress write failed: ${e}`));
  };
  const changed = () => {
    timer ??= setTimeout(write, Math.max(0, last + progressMs - Date.now()));
  };

  // Process slot k runs the next chunk until none is left, and uploads each chunk's raw.json as soon as it ends.
  const rawKeys = [...finished.keys];
  let next = 0;
  let stopped = false; // after a failure or a Spot notice, runJob kills the running processes: start no new chunk
  const slot = async (k: number) => {
    for (let c = next++; c < chunks.length && !stopped; c = next++) {
      const instances = chunks[c];
      const f = { request, instances: join(dir, `chunk-${c}.json`), out: join(dir, `out-${c}`) };
      await writeFile(f.instances, JSON.stringify({ ...set, instances }));
      await runShard(k, deps.command(f), tracker, changed, log, children);
      const body = await readFile(join(f.out, 'raw.json'));
      const raw = rawFileSchema.safeParse(JSON.parse(body.toString('utf8')));
      if (!raw.success) throw new WorkerError('Worker.BadOutput', `chunk ${c}: raw.json does not match knapsack-raw v1: ${raw.error.message.slice(0, 2000)}`);
      const rawKey = s3Keys.rawShard(job.runId, job.env, instances[0].id);
      await deps.s3.send(new PutObjectCommand({ Bucket: job.bucket, Key: rawKey, Body: body, ContentType: 'application/json' }));
      rawKeys.push(rawKey);
    }
  };
  const started = Date.now();
  await Promise.race([interrupted, Promise.all(Array.from({ length: slots }, (_, k) => slot(k)))]).catch((e: unknown) => {
    stopped = true;
    throw e;
  });
  if (timer) clearTimeout(timer);
  write();
  await writes;
  log(`${job.env}: ${remaining.length} instance(s) in ${chunks.length} chunk(s), ${((Date.now() - started) / 1000).toFixed(1)} s with ${slots} process(es)`);

  const result: WorkerResult = { rawKeys: rawKeys.sort(), processes, vcpus: deps.cpus, vm };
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

/** Raw files of this job that an earlier attempt uploaded (a Spot interruption, then on-demand): keys and instance ids. */
async function finishedRaws(s3: S3Client, job: WorkerJob): Promise<{ keys: string[]; ids: Set<number> }> {
  // shortcut: one ListObjectsV2 page (1000 keys); a run has at most a few dozen chunks per environment
  const res = await s3.send(new ListObjectsV2Command({ Bucket: job.bucket, Prefix: `${s3Keys.runPrefix(job.runId)}${job.env}/raw-` }));
  const keys = (res.Contents ?? []).map((o) => o.Key ?? '').filter((k) => /\/raw-\d+\.json$/.test(k));
  const ids = new Set<number>();
  for (const key of keys) for (const i of rawFileSchema.parse(await getJson(s3, job.bucket, key)).instances) ids.add(i.id);
  return { keys, ids };
}

/** `SET envs.<env>.<field> = …` (or the whole `envs.<env>` map with WHOLE), always with `version = version + 1`. */
async function updateEnv(ddb: DynamoDBClient, job: Pick<WorkerJob, 'runId' | 'env' | 'table'>, fields: Record<string, Value> & { state?: EnvState }, whole = false): Promise<void> {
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
