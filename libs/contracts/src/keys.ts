import type { Environment } from './common';

/** DynamoDB table `knapsack` (PLAN §4): on-demand, string PK/SK, TTL attribute `expiresAt`. */
export const TTL_ATTRIBUTE = 'expiresAt';

export const keys = {
  runPk: (runId: string) => `RUN#${runId}`,
  META_SK: 'META',
  /** List rows, newest first with ScanIndexForward=false. */
  RUNS_PK: 'RUNS',
  runsSk: (createdAt: string, runId: string) => `${createdAt}#${runId}`,
  QUEUE_PK: 'QUEUE',
  queueSk: (createdAt: string, runId: string) => `${createdAt}#${runId}`,
  /** Conditional put `{runId}` = at most one active run (Q11). */
  LOCK_PK: 'LOCK',
  LOCK_SK: 'ACTIVE',
  /** `{runId}` = the user's latest simulation; free when that run is terminal (one run per user, never released). */
  userLockPk: (sub: string) => `USER#${sub}`,
  USER_LOCK_SK: 'ACTIVE',
  /** `USER#<sub>` / `CREDITS#<monday>`: `{used}` credits of that week (ADR 0028), TTL after 5 weeks. */
  creditsSk: (week: string) => `CREDITS#${week}`,
  /** Kill switch flag set by cost-guard. */
  CONFIG_PK: 'CONFIG',
  RUNS_ENABLED_SK: 'RUNS_ENABLED',
} as const;

/** S3 bucket `knapsack-runs` (PLAN §4, §6). Only instance sets are cached across runs (Q33). */
export const s3Keys = {
  instanceSet: (hash: string) => `instances/${hash}.json`,
  runPrefix: (runId: string) => `runs/${runId}/`,
  /** A file listed in the manifest, by its relative name. */
  runObject: (runId: string, name: string) => `runs/${runId}/${name}`,
  manifest: (runId: string) => `runs/${runId}/manifest.json`,
  job: (runId: string, env: Environment) => `runs/${runId}/${env}/job.json`,
  /** One chunk's raw results, named after its first instance id (unique across attempts of the job). */
  rawShard: (runId: string, env: Environment, shard: number) => `runs/${runId}/${env}/raw-${shard}.json`,
} as const;
