import { ACCOUNT_RULES, accountIssues, accountLevel, accountRulesSchema, runCost, weekEnd, weekOf } from './accounts';
import { COMPUTER_IDS, DEFAULT_COMPUTER } from './computers';
import { runRequestSchema } from './run-request';
import { USE_CASES } from './use-cases';

describe('account types (ADR 0028)', () => {
  it('takes the highest group, viewer without one', () => {
    expect(accountLevel(['pro', 'administrator'])).toBe('administrator');
    expect(accountLevel(['pro', 'premium'])).toBe('premium');
    expect(accountLevel(['pro'])).toBe('pro');
    expect(accountLevel(['other'])).toBe('viewer');
    expect(accountLevel([])).toBe('viewer');
  });

  it('has valid first rules; only the administrator is unlimited', () => {
    for (const rules of Object.values(ACCOUNT_RULES)) expect(accountRulesSchema.parse(rules)).toEqual(rules);
    expect(ACCOUNT_RULES.administrator.weeklyCredits).toBeNull();
    expect(ACCOUNT_RULES.premium.weeklyCredits).toBe(2000);
    expect(ACCOUNT_RULES.pro.weeklyCredits).toBe(500);
  });

  it('costs instances × environments', () => {
    expect(runCost(runRequestSchema.parse({ instances: { count: 100 } }))).toBe(200);
    expect(runCost(runRequestSchema.parse({ environments: ['python'], instances: { count: 7 } }))).toBe(7);
  });

  it('starts weeks on Monday 00:00 UTC', () => {
    expect(weekOf('2026-11-23T00:00:00.000Z')).toBe('2026-11-23'); // Monday
    expect(weekOf('2026-11-29T23:59:59.999Z')).toBe('2026-11-23'); // Sunday
    expect(weekOf('2026-11-30T00:00:00.000Z')).toBe('2026-11-30');
    expect(weekOf('2027-01-01T12:00:00.000Z')).toBe('2026-12-28'); // across the year
    expect(weekEnd('2026-11-23')).toBe('2026-11-30T00:00:00.000Z');
  });

  it('lists each breach of the rules, never clamps', () => {
    const ok = runRequestSchema.parse({ environments: ['python'], algorithms: ['dp', 'greedy'], instances: { count: 50, max_items: 100 } });
    expect(accountIssues(ACCOUNT_RULES.pro, ok)).toEqual([]);
    const big = runRequestSchema.parse({ algorithms: ['dp', 'ising', 'qubo_a10'], instances: { count: 100, max_items: 101 } });
    expect(accountIssues(ACCOUNT_RULES.pro, big).map((i) => i.path)).toEqual(['instances.count', 'instances.max_items', 'algorithms', 'algorithms']);
    // No list = every algorithm, the blocked ones included.
    expect(accountIssues(ACCOUNT_RULES.pro, runRequestSchema.parse({ environments: ['python'], instances: { count: 10, max_items: 50 } })).map((i) => i.path)).toEqual(['algorithms']);
    expect(accountIssues(ACCOUNT_RULES.administrator, big)).toEqual([]);
    expect(accountIssues(ACCOUNT_RULES.premium, big)).toEqual([]);
  });

  it.each([['pro', 50], ['premium', 100], ['administrator', 100]] as const)('%s: at most %i simulations (ADR 0033)', (type, max) => {
    const paths = (count: number) => accountIssues(ACCOUNT_RULES[type], runRequestSchema.parse({ algorithms: ['dp', 'greedy'], instances: { count } })).map((i) => i.path);
    expect(paths(max)).toEqual([]);
    expect(paths(max + 1)).toEqual(['instances.count']);
    expect(paths(1000)).toEqual(['instances.count']);
  });

  it('limits the computers: pro has the default one only, in both environments', () => {
    const request = (computers?: object) => runRequestSchema.parse({ algorithms: ['dp', 'greedy'], instances: { count: 10 }, ...(computers && { computers }) });
    expect(request().environments).toEqual(['matlab', 'python']);
    for (const ok of [undefined, { matlab: DEFAULT_COMPUTER }, { matlab: DEFAULT_COMPUTER, python: DEFAULT_COMPUTER }]) {
      expect(accountIssues(ACCOUNT_RULES.pro, request(ok))).toEqual([]);
    }
    for (const id of COMPUTER_IDS.filter((c) => c !== DEFAULT_COMPUTER)) {
      expect(accountIssues(ACCOUNT_RULES.pro, request({ python: id })).map((i) => i.path)).toEqual(['computers.python']);
      // Also for an environment the run leaves out: the request still asks for it.
      expect(accountIssues(ACCOUNT_RULES.pro, { ...request({ matlab: id }), environments: ['python'] }).map((i) => i.path)).toEqual(['computers.matlab']);
      for (const type of ['premium', 'administrator'] as const) expect(accountIssues(ACCOUNT_RULES[type], request({ matlab: id, python: id }))).toEqual([]);
    }
    expect(accountRulesSchema.safeParse({ ...ACCOUNT_RULES.pro, computers: ['c7g.4xlarge-spot'] }).success).toBe(false);
  });

  it('lets a use case set the item range for every account type (ADR 0032)', () => {
    const cargo = runRequestSchema.parse({ use_case: 'cargo_loading', environments: ['python'], algorithms: ['dp', 'greedy'], instances: USE_CASES.cargo_loading.preset });
    expect(cargo.instances.max_items).toBe(100);
    expect(accountIssues(ACCOUNT_RULES.pro, cargo)).toEqual([]);
  });
});
