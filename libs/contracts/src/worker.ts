import { z } from 'zod';
import { algorithmIdSchema, environmentSchema, ulidSchema } from './common';
import { runRequestSchema } from './run-request';
import { vmSchema } from './run';

/** `s3://<bucket>/runs/<runId>/<env>/job.json`, read by the worker-agent (PLAN §4, §6). `taskToken` null = local run. */
export const workerJobSchema = z.strictObject({
  runId: ulidSchema,
  env: environmentSchema,
  request: runRequestSchema,
  instancesKey: z.string().min(1),
  processes: z.number().int().min(1).nullable(),
  taskToken: z.string().min(1).nullable(),
  table: z.string().min(1),
  bucket: z.string().min(1),
});
export type WorkerJob = z.infer<typeof workerJobSchema>;

/** Output of `SendTaskSuccess` (PLAN §6). */
export const workerResultSchema = z.strictObject({
  rawKeys: z.array(z.string().min(1)).min(1),
  processes: z.number().int().min(1),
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
