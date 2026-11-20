import { createHash } from 'node:crypto';
import { FAMILIES, INSTANCES_FORMAT, type Instance, type InstanceConfig, type InstanceSet } from '@ks/contracts';
import { mround, randi, seedState, type Rng } from './rng';

/**
 * Same generator as instances.py / kb_generate_instances.m (classic Pisinger families):
 * uncorrelated v ~ U(1, R); weakly_correlated v = max(w + U(-R/10, R/10), 1); strongly_correlated v = w + R/10.
 * Weights w ~ U(1, R); capacity = floor(capacity_ratio * sum(w)); n grows linearly from min_items to max_items.
 */
export function generateInstances(config: InstanceConfig): Instance[] {
  const { count, seed, min_items, max_items, max_coefficient: R, capacity_ratio } = config;
  const rng: Rng = { state: seedState(seed) };
  const tenth = Math.floor(R / 10);
  const out: Instance[] = [];
  for (let k = 1; k <= count; k++) {
    const n = count > 1 ? mround(min_items + ((max_items - min_items) * (k - 1)) / (count - 1)) : min_items;
    const family = FAMILIES[(k - 1) % FAMILIES.length];
    const weights = randi(rng, 1, R, n);
    let values: number[];
    if (family === 'uncorrelated') values = randi(rng, 1, R, n);
    else if (family === 'weakly_correlated') values = randi(rng, -tenth, tenth, n).map((noise, i) => Math.max(weights[i] + noise, 1));
    else values = weights.map((w) => w + tenth);
    const capacity = Math.floor(capacity_ratio * weights.reduce((a, b) => a + b, 0));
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
