#!/usr/bin/env node
// Local smoke of a worker image (lane A, PLAN §16): with the compose stack up (`pnpm local:up`) and `pnpm build:agent`
// done, put a 3-instance job (instances 1-3 of the v3 fixtures, global ids) in MinIO + a starting Run in DynamoDB Local,
// `docker run` the image, then check the raw shards (knapsack-raw v1), the counters and versions in DynamoDB, and the
// values against the v3 fixture. Table and bucket end in -lane-a.
//   node apps/worker-agent/smoke.mjs <python|matlab> [processes]
import { spawn } from 'node:child_process';
import { clearInterval, setInterval } from 'node:timers';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const require = createRequire(import.meta.url);
const { CreateTableCommand, DynamoDBClient, GetItemCommand, PutItemCommand } = require('@aws-sdk/client-dynamodb');
const { CreateBucketCommand, GetObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client } = require('@aws-sdk/client-s3');
const { keys, rawFileSchema, runRequestSchema, s3Keys } = require(join(root, 'dist', 'out', 'libs', 'contracts', 'src', 'index.js'));

const env = process.argv[2];
const processes = Number(process.argv[3] ?? 2);
if (!['python', 'matlab'].includes(env)) throw new Error('usage: smoke.mjs <python|matlab> [processes]');
const TABLE = 'knapsack-lane-a';
const BUCKET = 'knapsack-runs-lane-a';
const credentials = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };
const ddb = new DynamoDBClient({ region: 'eu-west-3', endpoint: 'http://localhost:8001', credentials });
const s3 = new S3Client({ region: 'eu-west-3', endpoint: 'http://localhost:9100', forcePathStyle: true, credentials });
const crockford = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const runId = '0' + Array.from({ length: 25 }, () => crockford[Math.floor(Math.random() * 32)]).join('');

await ddb
  .send(new CreateTableCommand({ TableName: TABLE, BillingMode: 'PAY_PER_REQUEST', AttributeDefinitions: [{ AttributeName: 'PK', AttributeType: 'S' }, { AttributeName: 'SK', AttributeType: 'S' }], KeySchema: [{ AttributeName: 'PK', KeyType: 'HASH' }, { AttributeName: 'SK', KeyType: 'RANGE' }] }))
  .catch((e) => (e.name === 'ResourceInUseException' ? null : Promise.reject(e)));
await s3.send(new CreateBucketCommand({ Bucket: BUCKET })).catch((e) => (/BucketAlready/.test(e.name) ? null : Promise.reject(e)));

const fixture = JSON.parse(readFileSync(join(root, 'test', 'fixtures', 'v3', `run-${env}.json`), 'utf8'));
const instances = fixture.instances.slice(0, 3).map(({ id, family, n, capacity, weights, values }) => ({ id, family, n, capacity, weights, values }));
const instancesKey = `instances/smoke-lane-a-${runId}.json`;
await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: instancesKey, Body: JSON.stringify({ format: 'knapsack-instances', format_version: 1, instance_config: fixture.instance_config, instances }) }));
const request = runRequestSchema.parse({ environments: [env], seed: fixture.instance_config.seed, instances: { count: 3 } });
const jobKey = s3Keys.job(runId, env);
await s3.send(new PutObjectCommand({ Bucket: BUCKET, Key: jobKey, Body: JSON.stringify({ runId, env, request, instancesKey, processes, taskToken: null, table: TABLE, bucket: BUCKET }) }));
const now = new Date().toISOString();
await ddb.send(new PutItemCommand({ TableName: TABLE, Item: { PK: { S: keys.runPk(runId) }, SK: { S: keys.META_SK }, runId: { S: runId }, version: { N: '1' }, status: { S: 'starting' }, createdAt: { S: now }, envs: { M: { [env]: { M: { state: { S: 'booting' } } } } } } }));

const meta = async () => (await ddb.send(new GetItemCommand({ TableName: TABLE, Key: { PK: { S: keys.runPk(runId) }, SK: { S: keys.META_SK } } }))).Item;
const seen = new Set();
const poll = setInterval(async () => {
  const item = await meta();
  const e = item?.envs?.M?.[env]?.M;
  const line = `v${item?.version?.N} ${item?.status?.S} ${e?.state?.S} ${e?.instancesDone?.N ?? '-'}/${e?.instancesTotal?.N ?? '-'} ${e?.currentAlgorithm?.S ?? ''} eta=${e?.etaSeconds?.N ?? 'null'}`;
  if (seen.has(line)) return;
  seen.add(line);
  console.log(`  dynamodb: ${line}`);
}, 500);

const t0 = Date.now();
const args = ['run', '--rm', '--add-host=host.docker.internal:host-gateway', '-e', `JOB_URI=s3://${BUCKET}/${jobKey}`, '-e', 'AWS_REGION=eu-west-3', '-e', 'DYNAMODB_ENDPOINT=http://host.docker.internal:8001', '-e', 'S3_ENDPOINT=http://host.docker.internal:9100', '-e', 'AWS_ACCESS_KEY_ID=minioadmin', '-e', 'AWS_SECRET_ACCESS_KEY=minioadmin', `knapsack-worker-${env}:local`];
const code = await new Promise((done) => spawn('docker', args, { stdio: ['ignore', 'inherit', 'inherit'] }).on('close', done));
clearInterval(poll);
const seconds = ((Date.now() - t0) / 1000).toFixed(1);
if (code !== 0) throw new Error(`worker exited with ${code}`);

const item = await meta();
const e = item.envs.M[env].M;
const listed = (await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, Prefix: s3Keys.runPrefix(runId) }))).Contents.map((o) => o.Key).sort();
const rawKeys = listed.filter((k) => /raw-\d+\.json$/.test(k));
const raws = await Promise.all(rawKeys.map(async (Key) => rawFileSchema.parse(JSON.parse(await (await s3.send(new GetObjectCommand({ Bucket: BUCKET, Key }))).Body.transformToString()))));
const results = Object.fromEntries(raws.flatMap((r) => r.instances).map((i) => [i.id, i.results]));
const checks = {
  'state done': e.state.S === 'done',
  'counters 3/3': e.instancesDone.N === '3' && e.instancesTotal.N === '3',
  [`processes ${processes}`]: e.processes.N === String(processes),
  'status running': item.status.S === 'running',
  'version bumped': Number(item.version.N) > 3,
  'raw chunks in MinIO, each instance once': raws.flatMap((r) => r.instances).length === 3,
  'instances 1-3 present': [1, 2, 3].every((id) => results[id]),
};
const algos = Object.keys(results[1]).filter((a) => a in fixture.instances[0].results).sort(); // the fixtures predate some algorithms
const differs = algos.filter((a) => [1, 2, 3].some((id) => results[id][a].value !== fixture.instances[id - 1].results[a].value));
console.log(`\n${env}: exit 0 in ${seconds} s, run ${runId}, objects ${listed.join(', ')}`);
console.log(`values equal to the v3 fixture: ${algos.filter((a) => !differs.includes(a)).join(', ')}${differs.length ? `; DIFFERENT: ${differs.join(', ')}` : ''}`);
for (const [name, ok] of Object.entries(checks)) console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}`);
if (!Object.values(checks).every(Boolean) || ['dp', 'bnb', 'ilp'].some((a) => differs.includes(a))) process.exit(1);
