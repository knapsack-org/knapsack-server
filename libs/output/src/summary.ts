/** Ports of knapsack-benchmark-python helpers/add_ratios.py and helpers/summary.py: same keys, same order, None → null. */

export interface Ratios {
  time: number;
  cpu: number;
  memory: number | null;
}

/** The fields of a run-file result that the summary reads. */
export interface ScoredResult {
  algorithm: string;
  exact: boolean;
  proven_optimal: boolean;
  feasible: boolean;
  is_optimal: boolean;
  gap_percent: number;
  cost: { wall_time_s: number; cpu_time_s: number; working_memory_bytes: number | null; operations: number | null; operations_unit: string };
  cost_ratio_vs_reference: Ratios;
}

export interface ScoredInstance {
  family: string;
  results: Record<string, ScoredResult>;
}

/** Cost of one result relative to the reference (> 1 = costlier). */
export function ratios(cost: ScoredResult['cost'], base: ScoredResult['cost']): Ratios {
  return {
    time: cost.wall_time_s / Math.max(base.wall_time_s, 1e-12),
    cpu: cost.cpu_time_s / Math.max(base.cpu_time_s, 1e-12),
    memory: cost.working_memory_bytes && base.working_memory_bytes ? cost.working_memory_bytes / base.working_memory_bytes : null,
  };
}

const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export const mean = (xs: number[]) => sum(xs) / xs.length;
export function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}
const max = (xs: number[]) => xs.reduce((a, b) => (b > a ? b : a));
/** Python `_stat`: drop None, then fn, or null when nothing is left. */
function stat(xs: (number | null)[], fn: (v: number[]) => number): number | null {
  const vals = xs.filter((x): x is number => x !== null);
  return vals.length ? fn(vals) : null;
}
const count = (xs: boolean[]) => xs.filter(Boolean).length;

export function summarize(runs: ScoredInstance[], algos: string[], totalTime: number) {
  const per: Record<string, ReturnType<typeof algorithmSummary>> = {};
  function algorithmSummary(name: string) {
    const res = runs.map((r) => r.results[name]);
    const fam = runs.map((r) => r.family);
    const gaps = res.map((x) => x.gap_percent);
    const t = res.map((x) => x.cost.wall_time_s);
    const m = res.map((x) => x.cost.working_memory_bytes);
    const ops = res.map((x) => x.cost.operations);
    return {
      algorithm: res[0].algorithm,
      exact: res[0].exact,
      num_optimal: count(res.map((x) => x.is_optimal)),
      num_proven_optimal: count(res.map((x) => Boolean(x.proven_optimal))),
      num_feasible: count(res.map((x) => x.feasible)),
      mean_gap_percent: mean(gaps),
      max_gap_percent: max(gaps),
      total_wall_time_s: sum(t),
      mean_wall_time_s: mean(t),
      median_wall_time_s: median(t),
      max_wall_time_s: max(t),
      mean_cpu_time_s: mean(res.map((x) => x.cost.cpu_time_s)),
      mean_working_memory_bytes: stat(m, mean),
      median_working_memory_bytes: stat(m, median),
      max_working_memory_bytes: stat(m, max),
      mean_operations: stat(ops, mean),
      max_operations: stat(ops, max),
      operations_unit: res[0].cost.operations_unit,
      median_time_ratio_vs_reference: stat(res.map((x) => x.cost_ratio_vs_reference.time), median),
      median_memory_ratio_vs_reference: stat(res.map((x) => x.cost_ratio_vs_reference.memory), median),
      by_family: [...new Set(fam)].sort().map((f) => {
        const sel = fam.flatMap((ff, i) => (ff === f ? [i] : []));
        return {
          family: f,
          count: sel.length,
          num_optimal: count(sel.map((i) => res[i].is_optimal)),
          mean_gap_percent: mean(sel.map((i) => gaps[i])),
          mean_wall_time_s: mean(sel.map((i) => t[i])),
          max_wall_time_s: max(sel.map((i) => t[i])),
          mean_working_memory_bytes: stat(sel.map((i) => m[i]), mean),
        };
      }),
    };
  }
  for (const name of algos) per[name] = algorithmSummary(name);
  return {
    num_instances: runs.length,
    total_time_seconds: totalTime,
    algorithms: per,
    ranking_by_median_time: [...algos].sort((a, b) => per[a].median_wall_time_s - per[b].median_wall_time_s),
  };
}
