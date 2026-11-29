import { z } from 'zod';
import {
  algorithmIdSchema,
  correlationSchema,
  DEFAULT_INSTANCE_CONFIG,
  DEFAULT_SEED,
  ENVIRONMENTS,
  environmentSchema,
  LIMITS,
  unique,
} from './common';
import { computerIdSchema } from './computers';
import { MAX_ITEMS, USE_CASES, useCaseIdSchema, useCaseIssues } from './use-cases';

const D = DEFAULT_INSTANCE_CONFIG;
/** Up to MAX_ITEMS; without a use case that sets the items, `runRequestSchema` holds them to LIMITS.maxItems (ADR 0032). */
const itemCount = z.number().int().min(1).max(MAX_ITEMS);

/**
 * `instances` of a run request: every field optional, defaults = config_instances (PLAN §4, Q11). Capacity: `capacity_ratio`
 * (default) or `capacity_items`, the weight of that many average items (ADR 0032), never both.
 */
export const requestInstancesSchema = z
  .strictObject({
    count: z.number().int().min(1).max(LIMITS.maxInstances).default(D.count),
    min_items: itemCount.default(D.min_items),
    max_items: itemCount.default(D.max_items),
    max_coefficient: z.number().int().min(1).max(LIMITS.maxCoefficient).default(D.max_coefficient),
    capacity_ratio: z.number().gt(0).lt(1).optional(),
    capacity_items: itemCount.optional(),
    correlation: z
      .strictObject({
        families: correlationSchema.shape.families.default([...D.correlation.families]),
        weak_noise_ratio: correlationSchema.shape.weak_noise_ratio.default(D.correlation.weak_noise_ratio),
        strong_offset_ratio: correlationSchema.shape.strong_offset_ratio.default(D.correlation.strong_offset_ratio),
      })
      .prefault({}),
  })
  .refine((c) => c.min_items <= c.max_items, { message: 'min_items must not exceed max_items', path: ['min_items'] })
  .refine((c) => c.capacity_ratio === undefined || c.capacity_items === undefined, {
    message: 'give capacity_ratio or capacity_items, not both',
    path: ['capacity_items'],
  })
  .transform((c) => (c.capacity_ratio === undefined && c.capacity_items === undefined ? { ...c, capacity_ratio: D.capacity_ratio } : c));

/** Partial algorithm settings; the API checks the rest against that algorithm's `config` schema (ajv, PLAN §6). */
export const requestAlgorithmConfigSchema = z.looseObject({
  repeats: z.number().int().min(1).max(LIMITS.maxRepeats).optional(),
});

/**
 * Body of `POST /api/v1/runs`, the worker job's `request` and the CLI's `--request` file (ADR 0014).
 * `algorithms` absent = every catalog algorithm; the reference `dp` is always added by the consumer.
 */
export const storedRunRequestSchema = z
  .strictObject({
    /** Optional (ADR 0026): absent = no use case. The instance settings must follow its rules; they are never clamped. */
    use_case: useCaseIdSchema.optional(),
    environments: z
      .array(environmentSchema)
      .min(1)
      .refine(unique, 'environments must be unique')
      .default([...ENVIRONMENTS]),
    /** Optional (ADR 0029): the worker computer per environment; absent = `DEFAULT_COMPUTER`. Ignored by local launchers. */
    computers: z.partialRecord(environmentSchema, computerIdSchema).optional(),
    seed: z.number().int().min(0).max(2_147_483_646).default(DEFAULT_SEED),
    instances: requestInstancesSchema.prefault({}),
    algorithms: z.array(algorithmIdSchema).min(1).refine(unique, 'algorithms must be unique').optional(),
    algorithm_config: z.record(algorithmIdSchema, requestAlgorithmConfigSchema).default({}),
  });
/**
 * A request as sent: the stored shape plus the use-case rules, its algorithm list, and LIMITS.maxItems where no use case
 * sets the items (stored runs and worker jobs, which carry no use case, may follow earlier or other rules).
 */
export const runRequestSchema = storedRunRequestSchema.superRefine((r, ctx) => {
  const useCase = r.use_case ? USE_CASES[r.use_case] : undefined;
  if (r.use_case) for (const issue of useCaseIssues(r.use_case, r.instances)) ctx.addIssue({ code: 'custom', ...issue });
  if (!useCase?.rules.items) {
    for (const key of ['min_items', 'max_items'] as const) {
      if (r.instances[key] > LIMITS.maxItems) {
        ctx.addIssue({ code: 'custom', path: ['instances', key], message: `at most ${LIMITS.maxItems} items without a use case that sets them` });
      }
    }
  }
  const allowed = useCase?.algorithms;
  if (allowed) {
    if (!r.algorithms) ctx.addIssue({ code: 'custom', path: ['algorithms'], message: `${r.use_case} runs list their algorithms among ${allowed.join(', ')}` });
    for (const id of r.algorithms ?? []) {
      if (!allowed.includes(id)) ctx.addIssue({ code: 'custom', path: ['algorithms'], message: `${r.use_case} does not offer ${id}` });
    }
  }
});
/** What clients send. */
export type RunRequestInput = z.input<typeof runRequestSchema>;
/** After parsing: defaults filled in. Stored in `Run.request`. */
export type RunRequest = z.output<typeof runRequestSchema>;
