import { z } from 'zod';
import { ENVIRONMENTS, LIMITS, type Environment } from './common';
import { COMPUTER_IDS, computerIdSchema, DEFAULT_COMPUTER } from './computers';
import type { RunRequest } from './run-request';
import { USE_CASES } from './use-cases';

/**
 * Account types (ADR 0028) = Cognito groups, highest first: a user in several groups gets the first one listed.
 * Signed in without one of these groups = `viewer` (reads runs, cannot run or upload); not signed in = guest (Knapview only).
 */
export const ACCOUNT_TYPES = ['administrator', 'premium', 'pro'] as const;
export type AccountType = (typeof ACCOUNT_TYPES)[number];
export const accountLevelSchema = z.enum([...ACCOUNT_TYPES, 'viewer']);
export type AccountLevel = z.infer<typeof accountLevelSchema>;

/** The Cognito access-token claim that lists the user's groups. */
export const GROUPS_CLAIM = 'cognito:groups';

export const accountRulesSchema = z.strictObject({
  /** Credits per week (Monday 00:00 UTC); null = unlimited. */
  weeklyCredits: z.number().int().min(0).nullable(),
  maxInstances: z.number().int().min(1).max(LIMITS.maxInstances),
  maxItems: z.number().int().min(1).max(LIMITS.maxItems),
  maxCoefficient: z.number().int().min(1).max(LIMITS.maxCoefficient),
  /** Algorithms this type may not select (the reference `dp` always runs). */
  blockedAlgorithms: z.array(z.string()),
  environments: z.array(z.enum(ENVIRONMENTS)).min(1),
  /** Worker computers this type may ask for (ADR 0033), always with the one a run without a choice gets. */
  computers: z.array(computerIdSchema).refine((ids) => ids.includes(DEFAULT_COMPUTER), 'must include the default computer'),
});
export type AccountRules = z.infer<typeof accountRulesSchema>;

// Changing a value = commit + deploy of the server (and of Knapview when it mirrors it). ADR 0033 (user, 2026-12-03):
// premium and administrator run at most 100 simulations, pro 50; LIMITS.maxInstances stays the images' limit.
export const ACCOUNT_RULES: Record<AccountType, AccountRules> = {
  administrator: { weeklyCredits: null, maxInstances: 100, maxItems: LIMITS.maxItems, maxCoefficient: LIMITS.maxCoefficient, blockedAlgorithms: [], environments: [...ENVIRONMENTS], computers: [...COMPUTER_IDS] },
  premium: { weeklyCredits: 2000, maxInstances: 100, maxItems: LIMITS.maxItems, maxCoefficient: LIMITS.maxCoefficient, blockedAlgorithms: [], environments: [...ENVIRONMENTS], computers: [...COMPUTER_IDS] },
  pro: { weeklyCredits: 500, maxInstances: 50, maxItems: 100, maxCoefficient: LIMITS.maxCoefficient, blockedAlgorithms: ['ising', 'qubo_a10'], environments: [...ENVIRONMENTS], computers: [DEFAULT_COMPUTER] },
};

/** The highest account type among `groups`, or `viewer`. */
export const accountLevel = (groups: readonly string[]): AccountLevel => ACCOUNT_TYPES.find((t) => groups.includes(t)) ?? 'viewer';

/** Owner (`createdBy`) of the read-only showcase runs that guests see; Cognito subs are UUIDs, so none can equal it. */
export const SHOWCASE_OWNER = 'public';

/** Credits a run costs: 1 per instance per environment (100 instances on both = 200). */
export const runCost = (request: Pick<RunRequest, 'instances' | 'environments'>): number => request.instances.count * request.environments.length;

/** Monday 00:00 UTC of the week holding `iso`, as `YYYY-MM-DD` (the credits ledger key). */
export function weekOf(iso: string): string {
  const d = new Date(iso);
  const monday = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - ((d.getUTCDay() + 6) % 7)));
  return monday.toISOString().slice(0, 10);
}

/** Next Monday 00:00 UTC after the week `week` (from `weekOf`), as an ISO date-time. */
export const weekEnd = (week: string): string => new Date(Date.parse(`${week}T00:00:00Z`) + 7 * 86_400_000).toISOString();

/** What a request asks beyond `rules`; never clamped (same rule as use cases, ADR 0026). */
export function accountIssues(rules: AccountRules, request: RunRequest): { path: string; message: string }[] {
  const issues: { path: string; message: string }[] = [];
  const { instances: i } = request;
  if (i.count > rules.maxInstances) issues.push({ path: 'instances.count', message: `at most ${rules.maxInstances} instances for this account` });
  // A use case that sets the item range sets it for every account type (ADR 0032).
  const itemsSet = request.use_case !== undefined && USE_CASES[request.use_case].rules.items !== undefined;
  if (!itemsSet && i.max_items > rules.maxItems) issues.push({ path: 'instances.max_items', message: `at most ${rules.maxItems} items for this account` });
  if (i.max_coefficient > rules.maxCoefficient) issues.push({ path: 'instances.max_coefficient', message: `at most ${rules.maxCoefficient} for this account` });
  for (const env of request.environments) {
    if (!rules.environments.includes(env as Environment)) issues.push({ path: 'environments', message: `${env} is not available for this account` });
  }
  for (const [env, id] of Object.entries(request.computers ?? {})) {
    if (!rules.computers.includes(id)) issues.push({ path: `computers.${env}`, message: `${id} is not available for this account` });
  }
  if (rules.blockedAlgorithms.length) {
    // No list = every catalog algorithm, blocked ones included.
    if (!request.algorithms) issues.push({ path: 'algorithms', message: `list the algorithms: ${rules.blockedAlgorithms.join(', ')} are not available for this account` });
    for (const id of request.algorithms ?? []) {
      if (rules.blockedAlgorithms.includes(id)) issues.push({ path: 'algorithms', message: `${id} is not available for this account` });
    }
  }
  return issues;
}

/** `GET /api/v1/me` → 200: the caller's account type, its rules (null for a viewer) and this week's credits (null = unlimited). */
export const meResponseSchema = z.strictObject({
  type: accountLevelSchema,
  rules: accountRulesSchema.nullable(),
  credits: z.strictObject({ weekly: z.number().int(), used: z.number().int(), remaining: z.number().int(), resetsAt: z.iso.datetime() }).nullable(),
});
export type MeResponse = z.infer<typeof meResponseSchema>;
