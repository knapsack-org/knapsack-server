/**
 * Worker image entrypoint (PLAN §6, P1): `node agent.mjs` runs the job at JOB_URI, `node agent.mjs describe` prints the
 * benchmark's `--describe` JSON (catalog, P6). The image sets BENCHMARK_ENV (and BENCHMARK_DIR for Octave).
 */
import { spawn } from 'node:child_process';
import { cpus, tmpdir } from 'node:os';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { S3Client } from '@aws-sdk/client-s3';
import { SFNClient } from '@aws-sdk/client-sfn';
import { environmentSchema, workerEnvSchema } from '@ks/contracts';
import { runJob, WorkerError } from './agent';
import { benchmarkCommand } from './command';
import { Imds } from './imds';

async function main(argv: string[]): Promise<number> {
  const env = environmentSchema.parse(process.env.BENCHMARK_ENV);
  if (argv[0] === 'describe') {
    const { cmd, args, cwd } = benchmarkCommand(env, null);
    const child = spawn(cmd, args, { cwd, stdio: 'inherit' });
    return new Promise((resolve) => child.on('close', (code) => resolve(code ?? 1)));
  }
  const cfg = workerEnvSchema.parse(process.env);
  if (!cfg.JOB_URI.includes(`/${env}/`)) throw new WorkerError('Worker.BadJob', `${cfg.JOB_URI} is not a ${env} job`);
  const s3 = new S3Client({ region: cfg.AWS_REGION, endpoint: cfg.S3_ENDPOINT, forcePathStyle: Boolean(cfg.S3_ENDPOINT), maxAttempts: 5 });
  const ddb = new DynamoDBClient({ region: cfg.AWS_REGION, endpoint: cfg.DYNAMODB_ENDPOINT, maxAttempts: 5 });
  const sfn = new SFNClient({ region: cfg.AWS_REGION, maxAttempts: 5 });
  const result = await runJob(cfg.JOB_URI, { s3, ddb, sfn, command: (f) => benchmarkCommand(env, f), workDir: tmpdir(), cpus: cpus().length, imds: new Imds() });
  console.log(`done: ${JSON.stringify(result)}`);
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    console.error(`worker-agent failed: ${e instanceof WorkerError ? `${e.code}: ` : ''}${e instanceof Error ? e.stack : e}`);
    process.exit(1);
  },
);
