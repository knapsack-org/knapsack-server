import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_CORRELATION, DEFAULT_INSTANCE_CONFIG, DEFAULT_SEED, instanceSetSchema } from '@ks/contracts';
import { buildInstanceSet, canonicalJson, generateInstances, hashInstanceSet, lcg, mround, randi, seedState } from '.';

const config = { seed: DEFAULT_SEED, ...DEFAULT_INSTANCE_CONFIG };

describe('rng', () => {
  it('follows Park-Miller from the seed state', () => {
    expect(seedState(0)).toBe(1);
    expect(seedState(-5)).toBe(6);
    expect(seedState(2147483646)).toBe(1);
    const rng = { state: 1 };
    expect(lcg(rng, 2)).toEqual([16807 / 2147483647, 282475249 / 2147483647]);
    expect(rng.state).toBe(282475249);
    expect(randi({ state: 1 }, 1, 10, 50).every((x) => Number.isInteger(x) && x >= 1 && x <= 10)).toBe(true);
    expect([mround(2.5), mround(2.49)]).toEqual([3, 2]);
  });
});

describe('instances', () => {
  it('builds a valid set with a stable hash that ignores key order', () => {
    const set = buildInstanceSet(config);
    expect(instanceSetSchema.parse(set).instances).toHaveLength(100);
    const reordered = { correlation: { strong_offset_ratio: 0.1, weak_noise_ratio: 0.1, families: [...DEFAULT_CORRELATION.families] } };
    expect(hashInstanceSet({ ...reordered, capacity_ratio: 0.5, max_coefficient: 100, max_items: 48, min_items: 10, count: 100, seed: 2026 })).toBe(set.hash);
    expect(hashInstanceSet({ ...config, seed: 1 })).not.toBe(set.hash);
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: 'x' })).toBe('{"a":"x","b":[1,{"c":2,"d":1}]}');
    expect(generateInstances({ ...config, count: 1 })[0].n).toBe(10);
  });

  // Parity (a), PLAN §14: the Node generator reproduces both v3 fixtures exactly.
  it.each(['matlab', 'python'])('reproduces the %s v3 fixture instances', (env) => {
    const v3 = JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/v3', `run-${env}.json`), 'utf8'));
    expect(v3.instance_config.correlation).toBeUndefined(); // written before ADR 0023: the defaults
    expect({ ...v3.instance_config, correlation: DEFAULT_CORRELATION }).toEqual(config);
    const expected = v3.instances.map(({ id, family, n, capacity, weights, values }: Record<string, unknown>) => ({ id, family, n, capacity, weights, values }));
    expect(generateInstances(v3.instance_config)).toEqual(expected);
    expect(generateInstances(config)).toEqual(expected);
  });

  // ADR 0023: families in a chosen order and non-default ratios, same instances as both benchmarks.
  it('reproduces the benchmarks on non-default correlation settings', () => {
    const fx = JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/instances-correlation.json'), 'utf8'));
    expect(fx.instance_config.correlation).toEqual({ families: ['strongly_correlated', 'weakly_correlated'], weak_noise_ratio: 0.3, strong_offset_ratio: 0.25 });
    expect(generateInstances(fx.instance_config)).toEqual(fx.instances);
  });

  it('applies one family and zero ratios', () => {
    const only = (families: string[], weak = 0.1, strong = 0.1) =>
      generateInstances({ ...config, count: 6, correlation: { families: families as never, weak_noise_ratio: weak, strong_offset_ratio: strong } });
    expect(only(['strongly_correlated'], 0.1, 0.2).every((i) => i.family === 'strongly_correlated' && i.values.every((v, k) => v === i.weights[k] + 20))).toBe(true);
    expect(only(['weakly_correlated'], 0).every((i) => i.values.every((v, k) => v === i.weights[k]))).toBe(true);
  });

  // ADR 0032: the capacity is the weight of capacity_items average items of each instance, the same ship for any n.
  it('takes the capacity from capacity_items when given', () => {
    const { capacity_ratio: _ratio, ...rest } = config;
    const set = generateInstances({ ...rest, count: 3, min_items: 2001, max_items: 3000, max_coefficient: 305, capacity_items: 2000, correlation: { families: ['uncorrelated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 } });
    expect(set.map((i) => i.n)).toEqual([2001, 2501, 3000]);
    for (const i of set) {
      const total = i.weights.reduce((a, b) => a + b, 0);
      expect(i.capacity).toBe(Math.floor((2000 * total) / i.n));
      expect(i.capacity).toBeLessThan(total);
    }
  });
});
