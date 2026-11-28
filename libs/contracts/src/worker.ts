import { z } from 'zod';
import { algorithmIdSchema, environmentSchema, ulidSchema } from './common';
import { storedRunRequestSchema } from './run-request';
import { vmSchema } from './run';

/** `s3://<bucket>/runs/<runId>/<env>/job.json`, read by the worker-agent (PLAN §4, §6). `taskToken` null = local run. */
export const workerJobSchema = z.strictObject({
  runId: ulidSchema,
  env: environmentSchema,
  request: storedRunRequestSchema,
  instancesKey: z.string().min(1),
  processes: z.number().int().min(1).nullable(),
  taskToken: z.string().min(1).nullable(),
  table: z.string().min(1),
  bucket: z.string().min(1),
});
export type WorkerJob = z.infer<typeof workerJobSchema>;

/**
 * Environment of a worker container (DockerLauncher locally, user-data on EC2; decisions D9). Credentials come from
 * the standard AWS variables (locally minioadmin) or the instance profile. Endpoints are unset on AWS.
 */
export const workerEnvSchema = z.object({
  JOB_URI: z.string().regex(/^s3:\/\/[a-z0-9.-]+\/runs\/[0-9A-HJKMNP-TV-Z]{26}\/(matlab|python)\/job\.json$/),
  AWS_REGION: z.string().min(1).default('eu-west-3'),
  DYNAMODB_ENDPOINT: z.url().optional(),
  S3_ENDPOINT: z.url().optional(),
});
export type WorkerEnv = z.infer<typeof workerEnvSchema>;

// Rules for every worker-agent write to `RUN#<runId>` / `META` (decisions D9), so `RunRepository.update` (conditional
// on `version`) and the SSE reader see each change:
// - every UpdateItem sets `version = version + 1`;
// - on start it sets `status = running` with the condition `status = starting` (a lost race is not an error);
// - locally (taskToken null) it uploads every chunk's `raw-<first instance id>.json` and writes `envs.<env>.processes` before `envs.<env>.state = done`.

/** Output of `SendTaskSuccess` (PLAN §6). */
export const workerResultSchema = z.strictObject({
  rawKeys: z.array(z.string().min(1)).min(1),
  processes: z.number().int().min(1),
  /** vCPUs of the worker machine (run file `server.vm.vcpus`); processes can be fewer. */
  vcpus: z.number().int().min(1).optional(),
  vm: vmSchema.nullable(),
});
export type WorkerResult = z.infer<typeof workerResultSchema>;

/** One stdout line per event: `@@progress {"instance":<id>,"algorithm":"<id>","event":"start"|"done"}` (PLAN §4). */
export const PROGRESS_PREFIX = '@@progress ';
export const progressEventSchema = z.strictObject({
  instance: z.number().int().min(1),
  algorithm: algorithmIdSchema,
  event: z.enum(['start', 'done']),
});
export type ProgressEvent = z.infer<typeof progressEventSchema>;

export const formatProgressLine = (event: ProgressEvent): string => PROGRESS_PREFIX + JSON.stringify(event);

/** The event on a progress line, or null for any other or malformed line. */
export function parseProgressLine(line: string): ProgressEvent | null {
  const text = line.trimEnd();
  if (!text.startsWith(PROGRESS_PREFIX)) return null;
  try {
    const parsed = progressEventSchema.safeParse(JSON.parse(text.slice(PROGRESS_PREFIX.length)));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
