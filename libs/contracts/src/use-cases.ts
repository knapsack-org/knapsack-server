import { z } from 'zod';
import { FAMILIES } from './common';

type Family = (typeof FAMILIES)[number];

/** Run use cases (ADR 0026). Labels and descriptions are Knapview's (i18n); the server only knows the rules. */
export const USE_CASE_IDS = ['cargo_loading', 'cutting_stock'] as const;
export const useCaseIdSchema = z.enum(USE_CASE_IDS);
export type UseCaseId = z.infer<typeof useCaseIdSchema>;

/** A setting a use case bounds (`min` to `max`, both included) or fixes (`value`). */
export type UseCaseRule = { min: number; max: number } | { value: number };
/** `items` bounds both `min_items` and `max_items`; the ratios are the `correlation` ones. */
export type UseCaseRuleKey = 'count' | 'items' | 'max_coefficient' | 'capacity_ratio' | 'weak_noise_ratio' | 'strong_offset_ratio';

export interface UseCase {
  rules: Partial<Record<UseCaseRuleKey, UseCaseRule>>;
  /** Fixed families, in this rotation order; absent = free. */
  families?: Family[];
  /** The instance settings Knapview fills in when the use case is picked; they pass `rules`. */
  preset: {
    count: number;
    min_items: number;
    max_items: number;
    max_coefficient: number;
    capacity_ratio: number;
    correlation: { families: Family[]; weak_noise_ratio: number; strong_offset_ratio: number };
  };
}

/** Cargo loading counts containers in blocks: the real ships hold up to 24,346, the run limit is 200 items. */
export const CONTAINERS_PER_ITEM = 125;
/**
 * The ships of cargo loading, smallest first: the first whose `maxItems` (largest real ship of the class in 20 ft boxes,
 * / CONTAINERS_PER_ITEM, rounded down) covers `max_items` sets the capacity ratio; the last one takes all above.
 */
export const CARGO_SHIPS = [
  { id: 'feeder', maxItems: 8, capacity_ratio: 0.7 },
  { id: 'panamax', maxItems: 40, capacity_ratio: 0.75 },
  { id: 'ulcv', maxItems: 194, capacity_ratio: 0.5 },
] as const;
export const cargoShip = (maxItems: number) => CARGO_SHIPS.find((s) => maxItems <= s.maxItems) ?? CARGO_SHIPS[2];

/** The rules of use case `id` for a run of up to `maxItems` items (cargo loading: the ship sets the capacity ratio). */
export const rulesFor = (id: UseCaseId, maxItems: number): UseCase['rules'] =>
  id === 'cargo_loading' ? { ...USE_CASES[id].rules, capacity_ratio: { value: cargoShip(maxItems).capacity_ratio } } : USE_CASES[id].rules;

// Units (Knapview texts and documentation/functional/parameters.md): weights and values are 1..max_coefficient integers,
// so each story names what one unit is. Capacity is capacity_ratio times the total weight on offer.
export const USE_CASES: Record<UseCaseId, UseCase> = {
  // 1 item = 125 containers, 1 weight unit = 100 kg per container (12.5 t per item; 305 = 30.5 t, the box limit).
  // Freight is priced per box, so uncorrelated. capacity_ratio is per ship (`rulesFor`); preset = Panamax.
  cargo_loading: {
    rules: { count: { min: 10, max: 50 }, items: { min: 2, max: 194 }, max_coefficient: { value: 305 } },
    families: ['uncorrelated'],
    preset: { count: 20, min_items: 2, max_items: 40, max_coefficient: 305, capacity_ratio: 0.75, correlation: { families: ['uncorrelated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
  // 1 weight unit = 1 cm (pieces up to 2 m), 1 value unit = 2 €; price = length + a fixed cutting fee (offset);
  // n 6–30 at ratio 0.4 gives a bar of about 2.4–12 m.
  cutting_stock: {
    rules: { count: { min: 20, max: 100 }, items: { min: 6, max: 30 }, max_coefficient: { value: 200 }, capacity_ratio: { value: 0.4 }, strong_offset_ratio: { min: 0.05, max: 0.25 } },
    families: ['strongly_correlated'],
    preset: { count: 50, min_items: 6, max_items: 30, max_coefficient: 200, capacity_ratio: 0.4, correlation: { families: ['strongly_correlated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
};

type Settings = UseCase['preset'];

/** Every way `settings` break use case `id`: the request path and a message. Empty = allowed. */
export function useCaseIssues(id: UseCaseId, settings: Settings): { path: (string | number)[]; message: string }[] {
  const { families } = USE_CASES[id];
  const rules = rulesFor(id, settings.max_items);
  const issues: { path: (string | number)[]; message: string }[] = [];
  const check = (key: UseCaseRuleKey, path: string[], v: number) => {
    const rule = rules[key];
    if (!rule) return;
    if ('value' in rule ? v !== rule.value : v < rule.min || v > rule.max) {
      issues.push({ path, message: 'value' in rule ? `${id} fixes ${rule.value}` : `${id} allows ${rule.min} to ${rule.max}` });
    }
  };
  check('count', ['instances', 'count'], settings.count);
  check('items', ['instances', 'min_items'], settings.min_items);
  check('items', ['instances', 'max_items'], settings.max_items);
  check('max_coefficient', ['instances', 'max_coefficient'], settings.max_coefficient);
  check('capacity_ratio', ['instances', 'capacity_ratio'], settings.capacity_ratio);
  check('weak_noise_ratio', ['instances', 'correlation', 'weak_noise_ratio'], settings.correlation.weak_noise_ratio);
  check('strong_offset_ratio', ['instances', 'correlation', 'strong_offset_ratio'], settings.correlation.strong_offset_ratio);
  // The rotation order changes the instances, so fixed families must match in order.
  if (families && families.join() !== settings.correlation.families.join()) {
    issues.push({ path: ['instances', 'correlation', 'families'], message: `${id} fixes ${families.join(', ')}` });
  }
  return issues;
}
