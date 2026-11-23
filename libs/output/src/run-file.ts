import { gzipSync } from 'node:zlib';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import { hashInstanceSet } from '@ks/instances';
import { RUN_SCHEMA_VERSION, runV4Schema, type Instance, type InstanceSet, type RawFile, type RawResult } from '@ks/contracts';
import { ratios, summarize, type ScoredInstance, type ScoredResult } from './summary';

/** `server` block of a run file (PLAN §4, run-v4.schema.json `$defs.server`). */
export interface ServerBlock {
  run_id: string;
  request: Record<string, unknown>;
  code: { benchmark_sha: string | null; server_version: string; image_digest: string | null };
  vm: { type: string; market: 'spot' | 'on-demand'; vcpus: number; region: string } | null;
  processes: number;
  phases_s: Record<'queued' | 'instances' | 'boot' | 'execution' | 'output', number | null>;
}

export interface BuildOptions {
  /** One raw file per shard (or the CLI's single raw.json); merged sorted by instance id. */
  raws: RawFile[];
  instanceSet: InstanceSet;
  server?: ServerBlock;
  /** Set for server runs: instances are stored once per run in this file and omitted here (Q31b). */
  instanceSetFile?: string;
  /** `summary.total_time_seconds`: execution wall clock. Default: the longest shard. */
  totalTimeSeconds?: number;
}

/** Run file v4 (run-v4.schema.json). Typed loosely: ajv against the JSON Schema is the check. */
export type RunFileV4 = Record<string, unknown> & { schema_version: 4; instances: Record<string, unknown>[] };

export class OutputValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutputValidationError';
  }
}

/** Raw result → run-file result: is_optimal and gap_percent after `feasible`, ratios last (fixture key order). */
function scoreResult(raw: RawResult, optimum: number, reference: RawResult): ScoredResult & Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = value;
    if (key === 'feasible') {
      out.is_optimal = raw.value === optimum;
      out.gap_percent = optimum > 0 ? (100 * (optimum - raw.value)) / optimum : 0.0;
    }
  }
  out.cost_ratio_vs_reference = ratios(raw.cost as ScoredResult['cost'], reference.cost as ScoredResult['cost']);
  return out as ScoredResult & Record<string, unknown>;
}

/** Merge shards, compute optimum / gaps / ratios / summary, add environment, `server`, `instance_set` (PLAN §6 output). */
export function buildRunFile(options: BuildOptions): RunFileV4 {
  const { raws, instanceSet, server, instanceSetFile } = options;
  if (!raws.length) throw new OutputValidationError('no raw files');
  const head = raws[0];
  for (const raw of raws) {
    if (raw.project !== head.project || raw.reference_algorithm !== head.reference_algorithm) throw new OutputValidationError('raw shards disagree on project or reference');
  }
  const ref = head.reference_algorithm;
  const ids = head.algorithms.map((a) => a.id);
  const byId = new Map<number, Instance>(instanceSet.instances.map((i) => [i.id, i]));
  const rawInstances = raws.flatMap((r) => r.instances).sort((a, b) => a.id - b.id);
  if (new Set(rawInstances.map((i) => i.id)).size !== rawInstances.length) throw new OutputValidationError('duplicate instance ids across shards');

  const runs = rawInstances.map((raw) => {
    const inst = byId.get(raw.id);
    if (!inst) throw new OutputValidationError(`instance ${raw.id} is not in the instance set`);
    const reference = raw.results[ref];
    if (!reference) throw new OutputValidationError(`instance ${raw.id} has no ${ref} result`);
    const optimum = reference.value;
    const results: Record<string, ScoredResult & Record<string, unknown>> = {};
    for (const id of ids) {
      if (!raw.results[id]) throw new OutputValidationError(`instance ${raw.id} has no ${id} result`);
      results[id] = scoreResult(raw.results[id], optimum, reference);
    }
    const data = instanceSetFile ? {} : { weights: inst.weights, values: inst.values };
    return { id: raw.id, family: inst.family, n: inst.n, capacity: inst.capacity, ...data, optimum, optimal_items: reference.items, results };
  });

  const totalTime = options.totalTimeSeconds ?? Math.max(...raws.map((r) => r.timing.total_time_seconds));
  const labels = head.algorithms.map((a) => a.label).join(', ');
  const file: Record<string, unknown> = {
    project: head.project,
    schema_version: RUN_SCHEMA_VERSION,
    algorithms: head.algorithms,
    skipped_algorithms: head.skipped_algorithms,
    instance_config: head.instance_config,
    reference_algorithm: ref,
    description: `0-1 knapsack: ${labels}, compared on quality (gap to the ${ref} optimum) and execution cost (time, CPU, memory, operations)`,
    created: raws.map((r) => r.created).sort()[0],
    environment: head.environment,
    parameters: head.parameters,
    summary: summarize(runs as ScoredInstance[], ids, totalTime),
    instances: runs,
  };
  if (server) file.server = server;
  file.instance_set = { hash: instanceSet.hash ?? hashInstanceSet(instanceSet.instance_config), ...(instanceSetFile ? { file: instanceSetFile } : {}) };
  return file as RunFileV4;
}

let runValidator: ValidateFunction | undefined;
const ajv = () => new Ajv2020({ allowUnionTypes: true, allErrors: true });

function check(validate: ValidateFunction, data: unknown, where: string): void {
  if (!validate(data)) {
    const detail = (validate.errors ?? []).slice(0, 3).map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ');
    throw new OutputValidationError(`${where}: ${detail}`);
  }
}

/** ajv 2020: every entry/config/details against `algorithm_schemas` (Q29), then the file against run-v4.schema.json. */
export function validateRunFile(file: RunFileV4, algorithmSchemas: RawFile['algorithm_schemas']): void {
  const local = ajv();
  const algorithms = file.algorithms as { id: string; config: unknown }[];
  for (const entry of algorithms) {
    const schemas = algorithmSchemas[entry.id];
    if (!schemas) throw new OutputValidationError(`algorithm_schemas.${entry.id} is missing`);
    check(local.compile(schemas.entry), entry, `algorithms.${entry.id}`);
    check(local.compile(schemas.config), entry.config, `algorithms.${entry.id}.config`);
    const details = local.compile(schemas.details);
    for (const inst of file.instances) {
      const results = inst.results as Record<string, { details: unknown }>;
      check(details, results[entry.id].details, `instances[${String(inst.id)}].results.${entry.id}.details`);
    }
  }
  runValidator ??= ajv().compile(runV4Schema);
  check(runValidator, file, 'run file');
}

export const gzipJson = (value: unknown): Buffer => gzipSync(JSON.stringify(value));

/**
 * An uploaded run file (ADR 0022): v4 against run-v4.schema.json, and self-contained (instances embedded), since the
 * server holds no instance set for it. Per-algorithm schemas are not checked: the file may use algorithms or settings
 * this server's catalog does not have.
 */
export function checkUploadedRunFile(file: Record<string, unknown>): asserts file is RunFileV4 {
  runValidator ??= ajv().compile(runV4Schema);
  check(runValidator, file, 'run file');
  if ((file.instance_set as { file?: unknown } | undefined)?.file !== undefined)
    throw new OutputValidationError('run file: instance_set.file must be absent (the instances must be in the file)');
}
