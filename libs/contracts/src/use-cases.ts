import { z } from 'zod';
import { FAMILIES } from './common';

type Family = (typeof FAMILIES)[number];

/** Run use cases (ADR 0026). Labels and descriptions are Knapview's (i18n); the server only knows the rules. */
export const USE_CASE_IDS = ['cargo_loading', 'capital_budgeting', 'cloud_packing', 'portfolio', 'ad_slots'] as const;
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

// shortcut: the values are the design placeholders of 2026-11-26 (open question 15); edit them here and in Knapview's copy.
export const USE_CASES: Record<UseCaseId, UseCase> = {
  cargo_loading: {
    rules: { count: { min: 20, max: 50 }, items: { min: 50, max: 120 }, max_coefficient: { value: 1000 }, capacity_ratio: { value: 0.5 }, strong_offset_ratio: { min: 0.05, max: 0.2 } },
    families: ['strongly_correlated'],
    preset: { count: 30, min_items: 60, max_items: 100, max_coefficient: 1000, capacity_ratio: 0.5, correlation: { families: ['strongly_correlated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
  capital_budgeting: {
    rules: { count: { min: 10, max: 30 }, items: { min: 10, max: 30 }, max_coefficient: { min: 100, max: 500 }, capacity_ratio: { min: 0.2, max: 0.4 }, weak_noise_ratio: { min: 0.1, max: 0.3 } },
    families: ['weakly_correlated'],
    preset: { count: 20, min_items: 10, max_items: 30, max_coefficient: 300, capacity_ratio: 0.3, correlation: { families: ['weakly_correlated'], weak_noise_ratio: 0.2, strong_offset_ratio: 0.1 } },
  },
  cloud_packing: {
    rules: { count: { min: 50, max: 100 }, items: { min: 100, max: 200 }, max_coefficient: { value: 100 }, capacity_ratio: { min: 0.6, max: 0.8 } },
    families: ['uncorrelated'],
    preset: { count: 80, min_items: 100, max_items: 200, max_coefficient: 100, capacity_ratio: 0.7, correlation: { families: ['uncorrelated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
  portfolio: {
    rules: { count: { min: 30, max: 60 }, items: { min: 20, max: 60 }, max_coefficient: { value: 1000 }, capacity_ratio: { value: 0.25 } },
    families: ['weakly_correlated', 'strongly_correlated'],
    preset: { count: 40, min_items: 20, max_items: 60, max_coefficient: 1000, capacity_ratio: 0.25, correlation: { families: ['weakly_correlated', 'strongly_correlated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
  ad_slots: {
    rules: { count: { min: 20, max: 80 }, items: { min: 80, max: 200 }, max_coefficient: { min: 50, max: 200 }, capacity_ratio: { min: 0.1, max: 0.3 } },
    families: ['uncorrelated', 'weakly_correlated'],
    preset: { count: 50, min_items: 80, max_items: 160, max_coefficient: 120, capacity_ratio: 0.2, correlation: { families: ['uncorrelated', 'weakly_correlated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } },
  },
};

type Settings = UseCase['preset'];

/** Every way `settings` break use case `id`: the request path and a message. Empty = allowed. */
export function useCaseIssues(id: UseCaseId, settings: Settings): { path: (string | number)[]; message: string }[] {
  const { rules, families } = USE_CASES[id];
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
