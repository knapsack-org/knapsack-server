import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_INSTANCE_CONFIG, DEFAULT_SEED, instanceSetSchema } from '@ks/contracts';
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
    expect(hashInstanceSet({ capacity_ratio: 0.5, max_coefficient: 100, max_items: 48, min_items: 10, count: 100, seed: 2026 })).toBe(set.hash);
    expect(hashInstanceSet({ ...config, seed: 1 })).not.toBe(set.hash);
    expect(canonicalJson({ b: [1, { d: 1, c: 2 }], a: 'x' })).toBe('{"a":"x","b":[1,{"c":2,"d":1}]}');
    expect(generateInstances({ ...config, count: 1 })[0].n).toBe(10);
  });

  // Parity (a), PLAN §14: the Node generator reproduces both v3 fixtures exactly.
  it.each(['matlab', 'python'])('reproduces the %s v3 fixture instances', (env) => {
    const v3 = JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/v3', `run-${env}.json`), 'utf8'));
    expect(v3.instance_config).toEqual(config);
    const expected = v3.instances.map(({ id, family, n, capacity, weights, values }: Record<string, unknown>) => ({ id, family, n, capacity, weights, values }));
    expect(generateInstances(v3.instance_config)).toEqual(expected);
  });
});
