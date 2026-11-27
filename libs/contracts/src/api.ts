import { z } from 'zod';
import { ulidSchema } from './common';
import { runStatusSchema } from './run';

export const API_PREFIX = '/api/v1';

/** RFC 9457 body of every error response (copied from NB contracts). */
export const problemDetailsSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number().int(),
  detail: z.string().nullable().optional(),
  instance: z.string().optional(),
  correlationId: z.string().optional(),
  errors: z.array(z.object({ path: z.string(), message: z.string() })).optional(),
});
export type ProblemDetails = z.infer<typeof problemDetailsSchema>;

/** Problem `type`s with a meaning of their own (PLAN §4); every other error is `about:blank`. */
export const PROBLEM_TYPES = {
  invalidRequest: 'urn:knapsack:problem:invalid-request',
  queueFull: 'urn:knapsack:problem:queue-full',
  runsDisabled: 'urn:knapsack:problem:runs-disabled',
  notCancellable: 'urn:knapsack:problem:not-cancellable',
  /** The user already has a queued or running simulation (one at a time); `GET /runs/active` names it. */
  runInProgress: 'urn:knapsack:problem:run-in-progress',
  /** Only a terminal run can be deleted (ADR 0027): cancel it first. */
  runNotDeletable: 'urn:knapsack:problem:run-not-deletable',
  /** The account type cannot do this (ADR 0028): a viewer runs or uploads. */
  accountNotAllowed: 'urn:knapsack:problem:account-not-allowed',
  /** The request asks more than the account type allows (`errors` lists each breach). */
  configNotAllowed: 'urn:knapsack:problem:config-not-allowed',
  /** The run costs more credits than are left this week. */
  creditsExhausted: 'urn:knapsack:problem:credits-exhausted',
} as const;

/** `POST /api/v1/runs` → 202. */
export const createRunResponseSchema = z.strictObject({ runId: ulidSchema, status: runStatusSchema });
export type CreateRunResponse = z.infer<typeof createRunResponseSchema>;

/** `GET /api/v1/runs/active` → 200: the caller's queued or running simulation, or null. */
export const activeRunResponseSchema = z.strictObject({ runId: ulidSchema.nullable() });
export type ActiveRunResponse = z.infer<typeof activeRunResponseSchema>;

/**
 * `POST /api/v1/runs/uploads` → 201 (ADR 0022): a self-contained run file (v4) from Knapview, stored as a succeeded
 * run of source `upload`. `run` is checked against run-v4.schema.json by the API.
 */
export const uploadRunBodySchema = z.strictObject({
  fileName: z.string().trim().min(1).max(255),
  run: z.record(z.string(), z.unknown()),
});
export type UploadRunBody = z.infer<typeof uploadRunBodySchema>;

/** `GET /api/v1/runs/{id}/events` (P5, PLAN §8): `run` = full PublicRun on each version change, `end` on a terminal status. */
export const SSE_EVENTS = { run: 'run', end: 'end' } as const;
export const SSE_HEARTBEAT_MS = 15_000;
export const STATUS_POLL_MS = 1_000;

export const CACHE_CONTROL = {
  noStore: 'no-store',
  /** Runs and result files (Q39). */
  privateNoStore: 'private, no-store',
  /** Showcase list (ADR 0028): shared by every guest, may change when the set is tuned. */
  publicList: 'public, max-age=300',
  /** Showcase run and result files: never change once stored. */
  publicImmutable: 'public, max-age=86400',
} as const;

export const SECURITY_HEADERS = {
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
} as const;
export const CONTENT_SECURITY_POLICY = "default-src 'none'; frame-ancestors 'none'";

export const CORRELATION_HEADER = 'x-correlation-id';
/** CloudFront → origin secret from SSM (Q16, P5). */
export const ORIGIN_VERIFY_HEADER = 'x-origin-verify';
