import { createHash } from 'node:crypto';
import { DEFAULT_CORRELATION, INSTANCES_FORMAT, type Instance, type InstanceConfig, type InstanceSet } from '@ks/contracts';
import { mround, randi, seedState, type Rng } from './rng';

/**
 * Same generator as instances.py / kb_generate_instances.m (classic Pisinger families), rotated in the order of
 * `correlation.families` (default DEFAULT_CORRELATION: the three families, ratios 0.1):
 * uncorrelated v ~ U(1, R); weakly_correlated v = max(w + U(-a, a), 1), a = floor(weak_noise_ratio * R);
 * strongly_correlated v = w + floor(strong_offset_ratio * R).
 * Weights w ~ U(1, R); capacity = floor(capacity_ratio * sum(w)), or with `capacity_items` the weight of that many
 * average items, floor(capacity_items * sum(w) / n) (ADR 0032); n grows linearly from min_items to max_items.
 */
export function generateInstances(config: InstanceConfig): Instance[] {
  const { count, seed, min_items, max_items, max_coefficient: R, capacity_ratio, capacity_items } = config;
  const { families, weak_noise_ratio, strong_offset_ratio } = config.correlation ?? DEFAULT_CORRELATION;
  const rng: Rng = { state: seedState(seed) };
  const weak = Math.floor(weak_noise_ratio * R);
  const strong = Math.floor(strong_offset_ratio * R);
  const out: Instance[] = [];
  for (let k = 1; k <= count; k++) {
    const n = count > 1 ? mround(min_items + ((max_items - min_items) * (k - 1)) / (count - 1)) : min_items;
    const family = families[(k - 1) % families.length];
    const weights = randi(rng, 1, R, n);
    let values: number[];
    if (family === 'uncorrelated') values = randi(rng, 1, R, n);
    else if (family === 'weakly_correlated') values = randi(rng, -weak, weak, n).map((noise, i) => Math.max(weights[i] + noise, 1));
    else values = weights.map((w) => w + strong);
    const total = weights.reduce((a, b) => a + b, 0);
    const capacity = capacity_items === undefined ? Math.floor(capacity_ratio! * total) : Math.floor((capacity_items * total) / n);
    out.push({ id: k, family, n, capacity, weights, values });
  }
  return out;
}

/** JSON with object keys sorted at every level. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

/** sha256(canonical JSON {seed, instance_config}) with instance_config = the generator settings (PLAN §6). */
export function hashInstanceSet(config: InstanceConfig): string {
  const { seed, ...instance_config } = config;
  return createHash('sha256').update(canonicalJson({ seed, instance_config })).digest('hex');
}

/** The instance-set file (decisions D4) for `config`. */
export function buildInstanceSet(config: InstanceConfig): InstanceSet {
  return { format: INSTANCES_FORMAT, format_version: 1, hash: hashInstanceSet(config), instance_config: config, instances: generateInstances(config) };
}
