import { z } from 'zod';
import { FAMILIES, LIMITS } from './common';

type Family = (typeof FAMILIES)[number];

/** Run use cases (ADR 0026). Labels and descriptions are Knapview's (i18n); the server only knows the rules. */
export const USE_CASE_IDS = ['cargo_loading', 'cutting_stock'] as const;
export const useCaseIdSchema = z.enum(USE_CASE_IDS);
export type UseCaseId = z.infer<typeof useCaseIdSchema>;

/** A setting a use case bounds (`min` to `max`, both included) or fixes (`value`). */
export type UseCaseRule = { min: number; max: number } | { value: number };
/** `items` bounds both `min_items` and `max_items`; the ratios are the `correlation` ones. */
export type UseCaseRuleKey =
  | 'count'
  | 'items'
  | 'max_coefficient'
  | 'capacity_ratio'
  | 'capacity_items'
  | 'weak_noise_ratio'
  | 'strong_offset_ratio';

export interface UseCase {
  rules: Partial<Record<UseCaseRuleKey, UseCaseRule>>;
  /** Fixed families, in this rotation order; absent = free. */
  families?: Family[];
  /** The algorithms its runs may use, the reference `dp` included; absent = every catalog algorithm (ADR 0032). */
  algorithms?: string[];
  /** The instance settings Knapview fills in when the use case is picked; they pass `rules`. One capacity rule of the two. */
  preset: {
    count: number;
    min_items: number;
    max_items: number;
    max_coefficient: number;
    capacity_ratio?: number;
    capacity_items?: number;
    correlation: { families: Family[]; weak_noise_ratio: number; strong_offset_ratio: number };
  };
}

// Units (Knapview texts and documentation/functional/parameters.md): weights and values are 1..max_coefficient integers,
// so each story names what one unit is.
export const USE_CASES: Record<UseCaseId, UseCase> = {
  // ADR 0032: one Panamax. 1 item = one 40 ft container, 1 weight unit = 100 kg (305 = 30.5 t, the box limit); the ship
  // takes the weight of 2,000 average containers (about 4,000 TEU) and 2,001 to 3,000 wait, so some always stay behind.
  // Freight is priced per box, so uncorrelated. `algorithms`: those whose runs fit envTimeoutSeconds in both benchmarks,
  // measured 2026-11-29 on one 3,000-item instance (Octave: dp 86 s with its 5 repeats, sa 262 s; qubo, qubo_b, qc, ising
  // and fptas over 400 s or out of memory), see documentation/functional/parameters.md#cargo-loading-algorithms.
  // count 10–100: gate G2 (100 runs of 3,000 items) passed on AWS on 2026-12-03 (ADR 0033); preset 10, a Settings choice.
  cargo_loading: {
    rules: { count: { min: 10, max: 100 }, items: { min: 2001, max: 3000 }, max_coefficient: { value: 305 }, capacity_items: { value: 2000 } },
    families: ['uncorrelated'],
    algorithms: ['bnb', 'dp', 'ga', 'greedy', 'ilp'],
    preset: { count: 10, min_items: 2001, max_items: 3000, max_coefficient: 305, capacity_items: 2000, correlation: { families: ['uncorrelated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
  // 1 weight unit = 1 cm (pieces up to 2 m), 1 value unit = 2 €; price = length + a fixed cutting fee (offset);
  // n 6–30 at ratio 0.4 gives a bar of about 2.4–12 m.
  cutting_stock: {
    rules: { count: { min: 20, max: 100 }, items: { min: 6, max: 30 }, max_coefficient: { value: 200 }, capacity_ratio: { value: 0.4 }, strong_offset_ratio: { min: 0.05, max: 0.25 } },
    families: ['strongly_correlated'],
    preset: { count: 50, min_items: 6, max_items: 30, max_coefficient: 200, capacity_ratio: 0.4, correlation: { families: ['strongly_correlated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
};

/** The most items a request may ask for: `LIMITS.maxItems`, or more where a use case sets its own range (ADR 0032). */
export const MAX_ITEMS = Math.max(LIMITS.maxItems, ...Object.values(USE_CASES).map((u) => (u.rules.items && 'max' in u.rules.items ? u.rules.items.max : 0)));

type Settings = UseCase['preset'];

/** Every way `settings` break use case `id`: the request path and a message. Empty = allowed. */
export function useCaseIssues(id: UseCaseId, settings: Settings): { path: (string | number)[]; message: string }[] {
  const { rules, families } = USE_CASES[id];
  const issues: { path: (string | number)[]; message: string }[] = [];
  const check = (key: UseCaseRuleKey, path: string[], v: number | undefined) => {
    const rule = rules[key];
    if (!rule) return;
    if (v === undefined || ('value' in rule ? v !== rule.value : v < rule.min || v > rule.max)) {
      issues.push({ path, message: 'value' in rule ? `${id} fixes ${rule.value}` : `${id} allows ${rule.min} to ${rule.max}` });
    }
  };
  check('count', ['instances', 'count'], settings.count);
  check('items', ['instances', 'min_items'], settings.min_items);
  check('items', ['instances', 'max_items'], settings.max_items);
  check('max_coefficient', ['instances', 'max_coefficient'], settings.max_coefficient);
  check('capacity_ratio', ['instances', 'capacity_ratio'], settings.capacity_ratio);
  check('capacity_items', ['instances', 'capacity_items'], settings.capacity_items);
  check('weak_noise_ratio', ['instances', 'correlation', 'weak_noise_ratio'], settings.correlation.weak_noise_ratio);
  check('strong_offset_ratio', ['instances', 'correlation', 'strong_offset_ratio'], settings.correlation.strong_offset_ratio);
  // The rotation order changes the instances, so fixed families must match in order.
  if (families && families.join() !== settings.correlation.families.join()) {
    issues.push({ path: ['instances', 'correlation', 'families'], message: `${id} fixes ${families.join(', ')}` });
  }
  return issues;
}
