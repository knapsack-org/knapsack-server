import { INSTANCES_FORMAT, RAW_FORMAT, type InstanceSet, type RawFile } from '@ks/contracts';

/** Accept-anything schemas for v3 files, which carry no `algorithm_schemas`. */
const OPEN_SCHEMAS = { entry: {}, config: {}, details: {} };

type V3 = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

/**
 * Inverse of the output service on a v3 run file (test helper, parity (b), P8 fixtures): drop what Node computes
 * (Q28) and return the raw file and the instance set the benchmark would have produced.
 */
export function extractRaw(v3: V3, algorithmSchemas: RawFile['algorithm_schemas'] = {}): { raw: RawFile; instanceSet: InstanceSet } {
  const raw: RawFile = {
    format: RAW_FORMAT,
    format_version: 1,
    project: v3.project,
    created: v3.created,
    environment: v3.environment,
    algorithms: v3.algorithms,
    algorithm_schemas: Object.fromEntries(v3.algorithms.map((a: { id: string }) => [a.id, algorithmSchemas[a.id] ?? OPEN_SCHEMAS])),
    skipped_algorithms: v3.skipped_algorithms,
    reference_algorithm: v3.reference_algorithm,
    parameters: v3.parameters,
    instance_config: v3.instance_config,
    instances: v3.instances.map((inst: V3) => ({
      id: inst.id,
      results: Object.fromEntries(
        Object.entries(inst.results as V3).map(([id, r]) => {
          const { is_optimal: _o, gap_percent: _g, cost_ratio_vs_reference: _c, ...rest } = r as V3;
          return [id, rest];
        }),
      ),
    })),
    timing: { total_time_seconds: v3.summary.total_time_seconds },
  };
  const instanceSet: InstanceSet = {
    format: INSTANCES_FORMAT,
    format_version: 1,
    instance_config: v3.instance_config,
    instances: v3.instances.map(({ id, family, n, capacity, weights, values }: V3) => ({ id, family, n, capacity, weights, values })),
  };
  return { raw, instanceSet };
}
