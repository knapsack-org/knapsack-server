import { z } from 'zod';

/** zod-validated environment (copied from NB libs/config). Each service parses its schema once per container. */
const optionalUrl = z.url().optional();
const flag = (byDefault: '0' | '1') => z.enum(['0', '1', 'true', 'false']).default(byDefault).transform((v) => v === '1' || v === 'true');

export const commonEnvSchema = z.object({
  AWS_REGION: z.string().default('eu-west-3'),
  LOG_LEVEL: z.enum(['DEBUG', 'INFO', 'WARN', 'ERROR']).default('INFO'),
  /** DynamoDB Local (`http://localhost:8001`) and MinIO (`http://localhost:9100`, path-style). Unset on AWS. */
  DYNAMODB_ENDPOINT: optionalUrl,
  S3_ENDPOINT: optionalUrl,
  TABLE_NAME: z.string().min(1).default('knapsack'),
  BUCKET_NAME: z.string().min(1).default('knapsack-runs'),
  SERVER_VERSION: z.string().min(1).default('0.1.0'),
});
export type CommonEnv = z.infer<typeof commonEnvSchema>;

/** Orchestrator handlers, the local runner and the output service. */
export const orchestratorEnvSchema = commonEnvSchema.extend({
  /** `ec2` on AWS, `docker` locally (PLAN §2 local mapping). */
  LAUNCHER: z.enum(['ec2', 'docker']).default('ec2'),
  /** Local: image per environment, e.g. `knapsack-worker-python:local`. */
  WORKER_IMAGE_MATLAB: z.string().min(1).default('knapsack-worker-matlab:local'),
  WORKER_IMAGE_PYTHON: z.string().min(1).default('knapsack-worker-python:local'),
  /** Local: extra `docker run` args, e.g. `--network knapsack-local_default` (space separated). */
  DOCKER_RUN_ARGS: z.string().default(''),
  /** AWS: launch template names per environment (infra/prod, P2). */
  LAUNCH_TEMPLATE_MATLAB: z.string().min(1).default('knapsack-worker-matlab'),
  LAUNCH_TEMPLATE_PYTHON: z.string().min(1).default('knapsack-worker-python'),
  SUBNET_IDS: z.string().default(''),
  STATE_MACHINE_ARN: z.string().optional(),
  /** Benchmark commit per environment for `server.code` (images/pins.json at deploy). */
  BENCHMARK_SHA_MATLAB: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  BENCHMARK_SHA_PYTHON: z.string().regex(/^[0-9a-f]{7,40}$/).optional(),
  IMAGE_DIGEST_MATLAB: z.string().optional(),
  IMAGE_DIGEST_PYTHON: z.string().optional(),
  /** Worker processes per environment; unset = one per vCPU (Q20). */
  WORKER_PROCESSES: z.coerce.number().int().min(1).optional(),
  /** Janitor: VMs older than this are terminated (P3). */
  MAX_VM_AGE_MINUTES: z.coerce.number().int().min(1).default(45),
  /** SNS topic the janitor notifies when it terminates a VM. */
  ALERT_TOPIC_ARN: z.string().optional(),
});
export type OrchestratorEnv = z.infer<typeof orchestratorEnvSchema>;

export const apiEnvSchema = orchestratorEnvSchema.extend({
  PORT: z.coerce.number().int().positive().default(8095),
  /** `1` = local dev: CORS for CORS_ORIGIN, in-process LocalRunner instead of Step Functions. */
  LOCAL: flag('0'),
  CORS_ORIGIN: z.string().default('http://localhost:3000'),
  /** Kill switch from config; cost-guard also writes CONFIG/RUNS_ENABLED. Both must allow runs. */
  RUNS_ENABLED: flag('1'),
  OIDC_ISSUER: z.url().default('http://localhost:8085/knapsack'),
  /** JWKS URL; default `<issuer>/jwks` (mock-oauth2-server); Cognito: `<issuer>/.well-known/jwks.json`. */
  OIDC_JWKS_URL: optionalUrl,
  /** Accepted `client_id` claim (Cognito access tokens have no `aud`, PLAN §9). */
  OIDC_CLIENT_ID: z.string().min(1).default('knapview-local'),
  /** Directory with catalog.<env>.json (P6). */
  CATALOG_DIR: z.string().min(1).default('libs/catalog'),
  /** SSM SecureString with the CloudFront origin secret (Q16); unset locally = no check. */
  ORIGIN_VERIFY_PARAM: z.string().min(1).optional(),
});
export type ApiEnv = z.infer<typeof apiEnvSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

/** Parse `env` (default `process.env`) with `schema`; throws a readable ConfigError listing every bad key. */
export function loadConfig<S extends z.ZodType>(schema: S, env: Record<string, string | undefined> = process.env): z.infer<S> {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid environment: ${issues}`);
  }
  return parsed.data;
}
