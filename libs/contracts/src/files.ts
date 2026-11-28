import { z } from 'zod';
import {
  algorithmIdSchema,
  environmentSchema,
  familySchema,
  instanceConfigSchema,
  isoDateTimeSchema,
  itemListSchema,
  jsonObjectSchema,
  localDateTimeSchema,
  projectSchema,
  sha256Schema,
  ulidSchema,
} from './common';
import { storedRunRequestSchema } from './run-request';
import { runStatusSchema } from './run';
import runV4Schema from '../schemas/run-v4.schema.json';

/** `schema_version` of the run files Node writes; the JSON Schema is the source, Knapview's zod mirrors it (PLAN §4). */
export const RUN_SCHEMA_VERSION = 4;
export { runV4Schema };

const nullableNumber = z.number().nullable();

/** `algorithms[]` entry; the exact shape per algorithm is its `kp_algo_<id>_output.schema.json` `entry`. */
export const algorithmEntrySchema = z.strictObject({
  id: algorithmIdSchema,
  label: z.string().min(1),
  description: z.string(),
  short_label: z.string().min(1),
  exact: z.boolean(),
  reference: z.boolean(),
  config: jsonObjectSchema,
});
export type AlgorithmEntry = z.infer<typeof algorithmEntrySchema>;

/**
 * Content of `algorithms/<id>/kp_algo_<id>_output.schema.json` (ADR 0014): `$schema`, `entry`, `config`, `details`.
 * `entry.properties.config` is only `{type: object}`; the entry's `config` and a request's merged `algorithm_config`
 * are checked against the top-level `config` (decisions D9, Lane A D-A2).
 */
export const algorithmSchemasSchema = z.looseObject({ entry: jsonObjectSchema, config: jsonObjectSchema, details: jsonObjectSchema });

/** `results.<id>.cost`; implementations may add keys (output-format.md). */
export const costSchema = z.looseObject({
  repeats: z.number().int().min(1),
  wall_time_s: z.number().min(0),
  wall_time_min_s: z.number().min(0),
  cpu_time_s: z.number().min(0),
  working_memory_bytes: nullableNumber,
  process_memory_before_bytes: nullableNumber,
  process_memory_after_bytes: nullableNumber,
  process_memory_delta_bytes: nullableNumber,
  operations: nullableNumber,
  operations_unit: z.string(),
});

/** One `run_algorithm` result without the fields Node computes: is_optimal, gap_percent, cost_ratio_vs_reference (Q28). */
export const rawResultSchema = z.strictObject({
  algorithm: z.string().min(1),
  exact: z.boolean(),
  proven_optimal: z.boolean(),
  value: z.number(),
  items: itemListSchema,
  weight: z.number(),
  feasible: z.boolean(),
  cost: costSchema,
  details: jsonObjectSchema,
});
export type RawResult = z.infer<typeof rawResultSchema>;

export const environmentInfoSchema = z.looseObject({
  interpreter: z.enum(['GNU Octave', 'MATLAB', 'Python']),
  version: z.string().min(1),
  computer: z.string().min(1),
  process_memory_available: z.boolean(),
});

/** Raw results v1: one file per shard and per standalone CLI run (`raw.json`, PLAN §4, ADR 0014). */
export const RAW_FORMAT = 'knapsack-raw';
export const rawFileSchema = z.strictObject({
  format: z.literal(RAW_FORMAT),
  format_version: z.literal(1),
  project: projectSchema,
  created: localDateTimeSchema,
  environment: environmentInfoSchema,
  algorithms: z.array(algorithmEntrySchema).min(1),
  algorithm_schemas: z.record(algorithmIdSchema, algorithmSchemasSchema),
  skipped_algorithms: z.array(z.strictObject({ id: algorithmIdSchema, reason: z.string() })),
  reference_algorithm: algorithmIdSchema,
  parameters: jsonObjectSchema,
  instance_config: instanceConfigSchema,
  instances: z.array(z.strictObject({ id: z.number().int().min(1), results: z.record(algorithmIdSchema, rawResultSchema) })),
  timing: z.strictObject({ total_time_seconds: z.number().min(0) }),
});
export type RawFile = z.infer<typeof rawFileSchema>;

/** Output of the CLI's `--describe` / image `describe`, and the file `libs/catalog/catalog.<env>.json` (P6). */
export const describeOutputSchema = z.looseObject({
  project: projectSchema,
  environment: environmentInfoSchema,
  algorithms: z.array(algorithmEntrySchema).min(1),
  algorithm_schemas: z.record(algorithmIdSchema, algorithmSchemasSchema),
});
export type DescribeOutput = z.infer<typeof describeOutputSchema>;

/** `GET /api/v1/algorithms`: the describe output of each environment, keyed by environment (decisions D9). */
export const algorithmCatalogSchema = z.partialRecord(environmentSchema, describeOutputSchema);
export type AlgorithmCatalog = z.infer<typeof algorithmCatalogSchema>;

/** One generated instance; `id` is global even inside a shard (P7). */
export const instanceSchema = z
  .strictObject({
    id: z.number().int().min(1),
    family: familySchema,
    n: z.number().int().min(1),
    capacity: z.number().int().min(0),
    weights: z.array(z.number().int().min(1)),
    values: z.array(z.number().int().min(1)),
  })
  .refine((i) => i.weights.length === i.n && i.values.length === i.n, { message: 'weights and values must have n entries' });
export type Instance = z.infer<typeof instanceSchema>;

/**
 * Instance set file: S3 `instances/<hash>.json`, `runs/<id>/instances.json.gz`, shard files and the CLI's
 * `--instances` / `instances.json` (decisions D4). `hash` = sha256 of canonical JSON `{seed, instance_config}`;
 * the language generators may leave it out.
 */
export const INSTANCES_FORMAT = 'knapsack-instances';
export const instanceSetSchema = z.strictObject({
  format: z.literal(INSTANCES_FORMAT),
  format_version: z.literal(1),
  hash: sha256Schema.optional(),
  instance_config: instanceConfigSchema,
  instances: z.array(instanceSchema).min(1),
});
export type InstanceSet = z.infer<typeof instanceSetSchema>;

export const INSTANCES_FILE_NAME = 'instances.json.gz';
export const runFileName = (env: z.infer<typeof environmentSchema>) => `${env}.json.gz` as const;

/** `runs/<runId>/manifest.json` (PLAN §4): names are relative to `runs/<runId>/`. */
export const manifestSchema = z.strictObject({
  run_id: ulidSchema,
  created: isoDateTimeSchema,
  request: storedRunRequestSchema,
  files: z.partialRecord(environmentSchema, z.enum([runFileName('matlab'), runFileName('python')])),
  instances: z.literal(INSTANCES_FILE_NAME),
  status: runStatusSchema,
});
export type Manifest = z.infer<typeof manifestSchema>;
