/** Park-Miller minimal standard LCG: exact port of knapsack-benchmark-python helpers/rng.py (= kb_lcg / kb_randi / kb_seed). */
export const M31 = 2147483647;

/** Any integer seed → a valid state (1 .. 2**31 - 2). */
export const seedState = (seed: number): number => (Math.abs(Math.trunc(seed)) % 2147483646) + 1;

export interface Rng {
  state: number;
}

/** `count` numbers in (0, 1); advances `rng.state`. Products stay below 2**53, so doubles are exact. */
export function lcg(rng: Rng, count: number): number[] {
  const u = new Array<number>(count);
  for (let i = 0; i < count; i++) {
    rng.state = (16807 * rng.state) % M31;
    u[i] = rng.state / M31;
  }
  return u;
}

/** `count` integers uniformly drawn from lo..hi (MATLAB `kb_randi`). */
export const randi = (rng: Rng, lo: number, hi: number, count: number): number[] =>
  lcg(rng, count).map((u) => Math.min(lo + Math.floor(u * (hi - lo + 1)), hi));

/** MATLAB/Octave `round` for non-negative numbers (halves away from zero). */
export const mround = (x: number): number => Math.floor(x + 0.5);
