import { z } from 'zod';
import { algorithmIdSchema, environmentSchema, isoDateTimeSchema, ulidSchema } from './common';
import { storedRunRequestSchema } from './run-request';
import { useCaseIdSchema } from './use-cases';

export const RUN_STATUSES = ['queued', 'preparing', 'starting', 'running', 'formatting', 'succeeded', 'failed', 'cancelled'] as const;
export const runStatusSchema = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof runStatusSchema>;
export const TERMINAL_STATUSES = ['succeeded', 'failed', 'cancelled'] as const satisfies readonly RunStatus[];
export const isTerminalStatus = (status: RunStatus): boolean => (TERMINAL_STATUSES as readonly RunStatus[]).includes(status);

export const ENV_STATES = ['pending', 'booting', 'running', 'uploading', 'done', 'failed'] as const;
export const envStateSchema = z.enum(ENV_STATES);
export type EnvState = z.infer<typeof envStateSchema>;

/** Phase timings (Q34); also the keys of `server.phases_s` in the run file. */
export const PHASES = ['queued', 'instances', 'boot', 'execution', 'output'] as const;
export const phaseSchema = z.enum(PHASES);
export type Phase = z.infer<typeof phaseSchema>;

export const MARKETS = ['spot', 'on-demand'] as const;
export const marketSchema = z.enum(MARKETS);

export const vmSchema = z.strictObject({ instanceId: z.string().min(1), type: z.string().min(1), market: marketSchema });
export type Vm = z.infer<typeof vmSchema>;

export const phaseSpanSchema = z.strictObject({ start: isoDateTimeSchema, end: isoDateTimeSchema.nullable() });

/** Live progress of one environment, written by the worker-agent (≤ 1 update/s, PLAN §6). */
export const envProgressSchema = z.strictObject({
  state: envStateSchema,
  vm: vmSchema.nullable(),
  processes: z.number().int().min(1).nullable(),
  instancesDone: z.number().int().min(0),
  instancesTotal: z.number().int().min(0),
  currentAlgorithm: algorithmIdSchema.nullable(),
  startedAt: isoDateTimeSchema.nullable(),
  etaSeconds: z.number().min(0).nullable(),
});
export type EnvProgress = z.infer<typeof envProgressSchema>;

export const runErrorSchema = z.strictObject({ code: z.string().min(1), message: z.string() });

/** S3 keys of the results; `files.<env>` = `runs/<runId>/<env>.json.gz`. */
export const runOutputsSchema = z.strictObject({
  manifest: z.string().min(1),
  files: z.partialRecord(environmentSchema, z.string().min(1)),
});

/**
 * Where a run's results come from: a server simulation, a run file uploaded from Knapview (ADR 0022), or a read-only
 * showcase run owned by `SHOWCASE_OWNER` that guests and every user see (ADR 0028).
 */
export const RUN_SOURCES = ['simulation', 'upload', 'showcase'] as const;
export const runSourceSchema = z.enum(RUN_SOURCES);
export type RunSource = z.infer<typeof runSourceSchema>;

/** DynamoDB `RUN#<runId>` / `META` (PLAN §4). `version` +1 per update: ETag and SSE `id:`. */
export const runSchema = z.strictObject({
  runId: ulidSchema,
  version: z.number().int().min(1),
  status: runStatusSchema,
  request: storedRunRequestSchema,
  createdAt: isoDateTimeSchema,
  createdBy: z.string().min(1),
  phases: z.partialRecord(phaseSchema, phaseSpanSchema),
  envs: z.partialRecord(environmentSchema, envProgressSchema),
  executionArn: z.string().min(1).optional(),
  error: runErrorSchema.optional(),
  outputs: runOutputsSchema.optional(),
  /** Absent on runs created before uploads existed: a simulation. */
  source: runSourceSchema.optional(),
  /** Uploads only: the name of the file that was uploaded. */
  fileName: z.string().min(1).max(255).optional(),
  /** Simulations charged on the weekly credits (ADR 0028): `week` = Monday `YYYY-MM-DD`; absent = not charged (administrator). */
  credits: z.strictObject({ week: z.iso.date(), cost: z.number().int().min(1) }).optional(),
});
export type Run = z.infer<typeof runSchema>;

/** What the API and SSE send: `createdBy` (Cognito sub) is never shown (PLAN §4). Non-strict, so parsing a Run strips it. */
export const publicRunSchema = z.object(runSchema.omit({ createdBy: true }).shape);
export type PublicRun = z.infer<typeof publicRunSchema>;

/** DynamoDB `RUNS` / `<createdAt>#<runId>`: one row of the Server runs table (W-10). */
export const runListEntrySchema = z.strictObject({
  runId: ulidSchema,
  createdAt: isoDateTimeSchema,
  status: runStatusSchema,
  environments: z.array(environmentSchema).min(1),
  instanceCount: z.number().int().min(1),
  algorithms: z.array(algorithmIdSchema),
  phasesSeconds: z.partialRecord(phaseSchema, z.number().min(0)),
  source: runSourceSchema.optional(),
  fileName: z.string().min(1).max(255).optional(),
  /** `request.use_case` (ADR 0026); absent for uploads and for list rows written before ADR 0027. */
  useCase: useCaseIdSchema.optional(),
});
export type RunListEntry = z.infer<typeof runListEntrySchema>;

/** `GET /api/v1/runs?limit&cursor`. */
export const runListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(1024).optional(),
});
export const runListSchema = z.strictObject({ items: z.array(runListEntrySchema), nextCursor: z.string().nullable() });
export type RunList = z.infer<typeof runListSchema>;
