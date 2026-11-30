import { z } from 'zod';

/** Environment ids = benchmark repo suffixes = Knapview slots (PLAN §1). */
export const ENVIRONMENTS = ['matlab', 'python'] as const;
export const environmentSchema = z.enum(ENVIRONMENTS);
export type Environment = z.infer<typeof environmentSchema>;

export const PROJECTS = { matlab: 'knapsack-benchmark-matlab', python: 'knapsack-benchmark-python' } as const satisfies Record<Environment, string>;
export const projectSchema = z.enum([PROJECTS.matlab, PROJECTS.python]);

/**
 * Run limits (Q11). `maxInstances` is the most any account may be given (ADR 0033); what each one may ask is in
 * `ACCOUNT_RULES`. The worker images bundle this limit: raise it only together with new images. `maxCoefficient`
 * bounds the dp table (n × C cells), see decisions D3.
 */
export const LIMITS = {
  maxInstances: 1000,
  maxItems: 200,
  maxRepeats: 5,
  maxCoefficient: 1000,
  maxQueued: 5,
  envTimeoutSeconds: 1800,
} as const;

export const REFERENCE_ALGORITHM = 'dp';
export const DEFAULT_SEED = 2026;
export const FAMILIES = ['uncorrelated', 'weakly_correlated', 'strongly_correlated'] as const;
export const familySchema = z.enum(FAMILIES);

/** Instance correlation settings (ADR 0023), same values as config_instances.py / kb_config_instances.m. */
export const DEFAULT_CORRELATION = { families: [...FAMILIES] as (typeof FAMILIES)[number][], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 };
/** Same values as config_instances.py / kb_config_instances.m. */
export const DEFAULT_INSTANCE_CONFIG = {
  count: 100,
  min_items: 10,
  max_items: 48,
  max_coefficient: 100,
  capacity_ratio: 0.5,
  correlation: DEFAULT_CORRELATION,
} as const;

export const ulidSchema = z.string().regex(/^[0-9A-HJKMNP-TV-Z]{26}$/);
export const isoDateTimeSchema = z.iso.datetime();
/** `YYYY-MM-DDTHH:MM:SS`, local time, as the benchmarks write `created`. */
export const localDateTimeSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
export const algorithmIdSchema = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
export const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const jsonObjectSchema = z.record(z.string(), z.unknown());

const positiveInt = z.number().int().min(1);
export const itemListSchema = z.array(positiveInt);

const ratio = z.number().min(0).max(1);
/** `correlation` block: families rotated in this order (1 to 3 distinct), weak noise and strong offset ratios. */
export const correlationSchema = z.strictObject({
  families: z.array(familySchema).min(1).max(FAMILIES.length).refine((f) => new Set(f).size === f.length, 'families must be unique'),
  weak_noise_ratio: ratio,
  strong_offset_ratio: ratio,
});
export type Correlation = z.infer<typeof correlationSchema>;

/**
 * Generator settings without the seed (`parameters.instances`). No request limits here: standalone CLI runs may exceed them.
 * `correlation` is optional: files written before it existed (2026-11-26) used DEFAULT_CORRELATION.
 * Capacity: `capacity_ratio` × total weight, or the weight of `capacity_items` average items (ADR 0032); exactly one.
 */
const generatorFields = {
  count: positiveInt,
  min_items: positiveInt,
  max_items: positiveInt,
  max_coefficient: positiveInt,
  capacity_ratio: z.number().gt(0).lt(1).optional(),
  capacity_items: positiveInt.optional(),
  correlation: correlationSchema.optional(),
};
const oneCapacity = (c: { capacity_ratio?: number; capacity_items?: number }) => (c.capacity_ratio === undefined) !== (c.capacity_items === undefined);
const oneCapacityError = { message: 'exactly one of capacity_ratio and capacity_items', path: ['capacity_ratio'] };
export const generatorConfigSchema = z.strictObject(generatorFields).refine(oneCapacity, oneCapacityError);

/** `instance_config` of raw, instance-set and run files: the seed plus the generator settings. */
export const instanceConfigSchema = z.strictObject({ ...generatorFields, seed: z.number().int().min(0) }).refine(oneCapacity, oneCapacityError);
export type InstanceConfig = z.infer<typeof instanceConfigSchema>;

export const unique = <T>(values: readonly T[]) => new Set(values).size === values.length;
