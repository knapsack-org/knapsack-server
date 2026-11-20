import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { RawFile } from '@ks/contracts';
import { buildRunFile, extractRaw, gzipJson, median, OutputValidationError, ratios, validateRunFile } from '.';
import { formatDir } from './cli';

const fixture = (env: string) => JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/v3', `run-${env}.json`), 'utf8'));

/** Differences: same key order everywhere; floats within relative 1e-9; everything else exact (PLAN §14 (b)). */
function diff(actual: unknown, expected: unknown, path = '$', out: string[] = []): string[] {
  if (typeof expected === 'number' && typeof actual === 'number' && !(Number.isInteger(expected) && Number.isInteger(actual))) {
    if (Math.abs(actual - expected) > 1e-9 * Math.max(Math.abs(expected), 1e-300)) out.push(`${path}: ${actual} != ${expected}`);
  } else if (expected && typeof expected === 'object' && actual && typeof actual === 'object') {
    const ka = Object.keys(actual);
    const ke = Object.keys(expected);
    if (ka.join() !== ke.join()) out.push(`${path}: keys ${ka.join()} != ${ke.join()}`);
    else for (const k of ke) diff((actual as Record<string, unknown>)[k], (expected as Record<string, unknown>)[k], `${path}.${k}`, out);
  } else if (actual !== expected) out.push(`${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
  return out;
}

/**
 * kb_add_ratios.m (v3 MATLAB fixture) divides by max(base, eps = 2.2e-16) and has no zero-memory guard; Node ports
 * add_ratios.py (1e-12, memory null when either is 0) for both environments. Only these per-instance ratios differ
 * (45 in the MATLAB fixture), accepted by the owner (decisions D12).
 */
const MATLAB_RATIO_RULE = /^\$\.instances\.\d+\.results\.\w+\.cost_ratio_vs_reference\.(cpu|memory): /;

describe('summary helpers', () => {
  it('matches Python median, ratio and None rules', () => {
    expect([median([3, 1, 2]), median([4, 1, 2, 3])]).toEqual([2, 2.5]);
    const c = (wall: number, mem: number | null) => ({ wall_time_s: wall, cpu_time_s: 0, working_memory_bytes: mem, operations: null, operations_unit: 'x' });
    expect(ratios(c(2, 0), c(1, 8))).toEqual({ time: 2, cpu: 0, memory: null });
    expect(ratios(c(1, 4), c(0, 8))).toEqual({ time: 1e12, cpu: 0, memory: 0.5 });
  });
});

describe.each(['matlab', 'python'])('output of the %s v3 fixture', (env) => {
  const v3 = fixture(env);
  const { raw, instanceSet } = extractRaw(v3);

  // Parity (b), PLAN §14: output(extractRaw(v3)) = the v3 file, computed fields included.
  it('reproduces every field, key order included, and validates as v4', () => {
    const file = buildRunFile({ raws: [raw], instanceSet });
    validateRunFile(file, raw.algorithm_schemas);
    const { schema_version, instance_set, ...rest } = file;
    expect(schema_version).toBe(4);
    expect(instance_set).toEqual({ hash: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const { schema_version: _v3, ...expected } = v3;
    const differences = diff(rest, expected);
    const unexpected = differences.filter((d) => env === 'python' || !MATLAB_RATIO_RULE.test(d));
    expect(unexpected).toEqual([]);
    if (differences.length) console.log(`${env}: ${differences.length} known ratio differences, e.g. ${differences.slice(0, 3).join(' | ')}`);
  });

  it('gives the same result from round-robin shards (P7) and omits instance data with a file', () => {
    const shards: RawFile[] = [0, 1, 2].map((k) => ({ ...raw, instances: raw.instances.filter((i) => i.id % 3 === k) }));
    const whole = buildRunFile({ raws: [raw], instanceSet });
    const merged = buildRunFile({ raws: shards, instanceSet, totalTimeSeconds: raw.timing.total_time_seconds });
    expect(merged).toEqual(whole);
    const server = buildRunFile({ raws: shards, instanceSet, instanceSetFile: 'instances.json.gz' });
    expect(server.instances[0]).not.toHaveProperty('weights');
    expect(server.instance_set).toMatchObject({ file: 'instances.json.gz' });
    validateRunFile(server, raw.algorithm_schemas);
    expect(JSON.parse(gunzipSync(gzipJson(server)).toString())).toEqual(server);
  });
});

describe('validation and errors', () => {
  const { raw, instanceSet } = extractRaw(fixture('python'));
  it('checks details against algorithm_schemas', () => {
    const file = buildRunFile({ raws: [raw], instanceSet });
    const strict = { ...raw.algorithm_schemas, dp: { entry: {}, config: {}, details: { type: 'object', required: ['nope'] } } };
    expect(() => validateRunFile(file, strict)).toThrow(/results\.dp\.details/);
    expect(() => validateRunFile(file, {})).toThrow(OutputValidationError);
  });
  it('rejects missing instances and duplicate shards', () => {
    expect(() => buildRunFile({ raws: [raw, raw], instanceSet })).toThrow(/duplicate/);
    expect(() => buildRunFile({ raws: [raw], instanceSet: { ...instanceSet, instances: instanceSet.instances.slice(1) } })).toThrow(/not in the instance set/);
  });
  it('CLI formats a directory with raw.json and instances.json', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ks-output-'));
    try {
      writeFileSync(join(dir, 'raw.json'), JSON.stringify(raw));
      writeFileSync(join(dir, 'instances.json'), JSON.stringify(instanceSet));
      const out = formatDir(dir);
      expect(out).toMatch(/run-18-11-26-19-32\.json$/);
      expect(JSON.parse(readFileSync(out, 'utf8')).instances[0].weights).toHaveLength(10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
