import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import {
  DEFAULT_INSTANCE_CONFIG,
  formatProgressLine,
  instanceSetSchema,
  isTerminalStatus,
  keys,
  manifestSchema,
  parseProgressLine,
  publicRunSchema,
  rawFileSchema,
  RUN_SCHEMA_VERSION,
  runListQuerySchema,
  runRequestSchema,
  storedRunRequestSchema,
  runSchema,
  runV4Schema,
  s3Keys,
  USE_CASE_IDS,
  USE_CASES,
  useCaseIssues,
  workerJobSchema,
} from '.';

const RUN_ID = '01JDZ8K6Q4N2M3P5R7S9T1V3W5';
const NOW = '2026-11-20T12:00:00.000Z';
const HASH = 'a'.repeat(64);

describe('RunRequest', () => {
  it('fills every default from an empty body', () => {
    expect(runRequestSchema.parse({})).toEqual({
      environments: ['matlab', 'python'],
      seed: 2026,
      instances: DEFAULT_INSTANCE_CONFIG,
      algorithm_config: {},
    });
  });

  it('keeps partial instance settings and algorithm config extras', () => {
    const r = runRequestSchema.parse({ environments: ['python'], instances: { count: 12 }, algorithms: ['sa'], algorithm_config: { sa: { repeats: 5, steps_factor: 2 } } });
    expect(r.instances).toEqual({ ...DEFAULT_INSTANCE_CONFIG, count: 12 });
    expect(r.algorithm_config.sa).toEqual({ repeats: 5, steps_factor: 2 });
  });

  it('fills and checks the correlation block', () => {
    const r = runRequestSchema.parse({ instances: { correlation: { families: ['uncorrelated'] } } });
    expect(r.instances.correlation).toEqual({ families: ['uncorrelated'], weak_noise_ratio: 0.1, strong_offset_ratio: 0.1 });
    for (const correlation of [{ families: [] }, { families: ['uncorrelated', 'uncorrelated'] }, { families: ['anti'] }, { weak_noise_ratio: -0.1 }, { strong_offset_ratio: 1.5 }, { nope: 1 }]) {
      expect(runRequestSchema.safeParse({ instances: { correlation } }).success).toBe(false);
    }
  });

  it('keeps no use case when none is sent', () => {
    expect(runRequestSchema.parse({}).use_case).toBeUndefined();
  });

  it.each(USE_CASE_IDS)('accepts the preset of use case %s', (id) => {
    const r = runRequestSchema.parse({ use_case: id, instances: USE_CASES[id].preset, algorithms: USE_CASES[id].algorithms });
    expect(r.use_case).toBe(id);
    expect(r.instances).toEqual(USE_CASES[id].preset);
  });

  it.each([
    ['count below the range', { count: 9 }, ['instances', 'count']],
    ['count above the range', { count: 101 }, ['instances', 'count']],
    ['min_items out of range', { min_items: 79 }, ['instances', 'min_items']],
    ['fixed coefficient changed', { max_coefficient: 305 }, ['instances', 'max_coefficient']],
    ['fixed families changed', { correlation: { ...USE_CASES.cargo_loading.preset.correlation, families: ['strongly_correlated'] } }, ['instances', 'correlation', 'families']],
    ['a capacity ratio instead of the ship', { capacity_items: undefined, capacity_ratio: 0.75 }, ['instances', 'capacity_items']],
    ['another ship size', { capacity_items: 2000 }, ['instances', 'capacity_items']],
    ['both capacity rules', { capacity_ratio: 0.75 }, ['instances', 'capacity_items']],
  ])('rejects cargo_loading with %s, at the field', (_name, change, path) => {
    const instances = { ...USE_CASES.cargo_loading.preset, ...change };
    const r = runRequestSchema.safeParse({ use_case: 'cargo_loading', instances, algorithms: USE_CASES.cargo_loading.algorithms });
    expect(r.success).toBe(false);
    expect(r.error?.issues.map((i) => i.path)).toEqual([path]);
  });

  it('cargo_loading offers 80 to 100 containers of 3 t on average to a ship of 50 (ADR 0035)', () => {
    const { preset, algorithms } = USE_CASES.cargo_loading;
    expect((1 + preset.max_coefficient) / 2).toBe(30); // mean weight in 100 kg units = 3,000 kg
    expect(preset.capacity_items).toBe(50);
    for (const [min_items, max_items] of [[80, 80], [90, 100]]) {
      expect(runRequestSchema.safeParse({ use_case: 'cargo_loading', algorithms, instances: { ...preset, min_items, max_items } }).success).toBe(true);
    }
    expect(runRequestSchema.safeParse({ use_case: 'cargo_loading', algorithms, instances: { ...preset, max_items: 101 } }).success).toBe(false);
    // S3 (G2 passed 2026-12-03): 10 to 100 simulations, preset 10.
    expect(preset.count).toBe(10);
    for (const count of [10, 100]) expect(runRequestSchema.safeParse({ use_case: 'cargo_loading', algorithms, instances: { ...preset, count } }).success).toBe(true);
  });

  it('holds requests without a use case to LIMITS.maxItems, but not stored requests', () => {
    expect(runRequestSchema.safeParse({ instances: { max_items: 200 } }).success).toBe(true);
    expect(runRequestSchema.safeParse({ instances: { max_items: 201 } }).error?.issues.map((i) => i.path)).toEqual([['instances', 'max_items']]);
    // Worker jobs carry no use case (workerRequest), so they are parsed as stored requests.
    expect(storedRunRequestSchema.safeParse({ instances: { min_items: 2001, max_items: 3000, capacity_items: 2000 } }).success).toBe(true);
  });

  it('accepts up to 1,000 simulations; the default stays 100 (ADR 0033)', () => {
    expect(runRequestSchema.parse({ instances: { count: 1000 } }).instances.count).toBe(1000);
    expect(runRequestSchema.parse({}).instances.count).toBe(100);
  });

  it('keeps one capacity rule: capacity_ratio by default, or capacity_items', () => {
    expect(runRequestSchema.parse({}).instances.capacity_ratio).toBe(0.5);
    const r = runRequestSchema.parse({ instances: { capacity_items: 20 } });
    expect(r.instances).not.toHaveProperty('capacity_ratio');
    expect(r.instances.capacity_items).toBe(20);
    expect(runRequestSchema.safeParse({ instances: { capacity_ratio: 0.5, capacity_items: 20 } }).success).toBe(false);
  });

  it('offers only the algorithms of the use case', () => {
    const base = { use_case: 'cutting_stock', instances: USE_CASES.cutting_stock.preset };
    USE_CASES.cutting_stock.algorithms = ['dp', 'greedy']; // no use case has a list since ADR 0035
    try {
      expect(runRequestSchema.safeParse({ ...base, algorithms: ['dp', 'fptas'] }).error?.issues.map((i) => i.message)).toEqual(['cutting_stock does not offer fptas']);
      expect(runRequestSchema.safeParse(base).error?.issues.map((i) => i.path)).toEqual([['algorithms']]);
    } finally {
      delete USE_CASES.cutting_stock.algorithms;
    }
  });

  it('cargo_loading offers every algorithm (ADR 0035)', () => {
    const base = { use_case: 'cargo_loading', instances: USE_CASES.cargo_loading.preset };
    expect(runRequestSchema.safeParse(base).success).toBe(true);
    expect(runRequestSchema.safeParse({ ...base, algorithms: ['dp', 'fptas', 'qubo_octave', 'ising', 'sa'] }).success).toBe(true);
  });

  it('reads a stored run that followed earlier use-case rules', () => {
    const old = { ...runRequestSchema.parse({}), use_case: 'cargo_loading' };
    expect(runRequestSchema.safeParse(old).success).toBe(false);
    expect(storedRunRequestSchema.parse(old).use_case).toBe('cargo_loading');
  });

  it('keeps the use case in a stored manifest', () => {
    const request = runRequestSchema.parse({ use_case: 'cutting_stock', instances: USE_CASES.cutting_stock.preset });
    const manifest = { run_id: RUN_ID, created: NOW, request, files: { python: 'python.json.gz' }, instances: 'instances.json.gz', status: 'succeeded' };
    expect(manifestSchema.parse(manifest).request.use_case).toBe('cutting_stock');
  });

  it('checks the use case against the filled defaults', () => {
    // The defaults (count 100, 10 to 48 items, three families) break every use case.
    expect(useCaseIssues('cargo_loading', DEFAULT_INSTANCE_CONFIG).length).toBeGreaterThan(0);
    expect(runRequestSchema.safeParse({ use_case: 'cargo_loading' }).success).toBe(false);
  });

  it.each([
    ['count > 1000', { instances: { count: 1001 } }],
    ['unknown use case', { use_case: 'space_mission' }],
    ['max_items > 200', { instances: { max_items: 201 } }],
    ['min_items > max_items', { instances: { min_items: 30, max_items: 20 } }],
    ['repeats > 5', { algorithm_config: { sa: { repeats: 6 } } }],
    ['unknown field', { priority: 1 }],
    ['unknown instance field', { instances: { size: 3 } }],
    ['no environment', { environments: [] }],
    ['duplicate environment', { environments: ['python', 'python'] }],
    ['unknown environment', { environments: ['julia'] }],
    ['bad algorithm id', { algorithms: ['../dp'] }],
    ['capacity_ratio = 1', { instances: { capacity_ratio: 1 } }],
  ])('rejects %s', (_name, body) => {
    expect(runRequestSchema.safeParse(body).success).toBe(false);
  });
});

describe('Run', () => {
  const run = {
    runId: RUN_ID,
    version: 3,
    status: 'running',
    request: runRequestSchema.parse({ environments: ['python'] }),
    createdAt: NOW,
    createdBy: 'sub-123',
    phases: { queued: { start: NOW, end: NOW }, instances: { start: NOW, end: null } },
    envs: {
      python: { state: 'running', vm: { instanceId: 'i-0abc', type: 'c7g.xlarge', market: 'spot' }, processes: 4, instancesDone: 10, instancesTotal: 100, currentAlgorithm: 'sa', startedAt: NOW, etaSeconds: 42 },
    },
  };

  it('round-trips through JSON and hides createdBy publicly', () => {
    expect(runSchema.parse(JSON.parse(JSON.stringify(run)))).toEqual(run);
    expect(publicRunSchema.parse(run)).not.toHaveProperty('createdBy');
    expect(runSchema.safeParse({ ...run, status: 'done' }).success).toBe(false);
    expect(runSchema.safeParse({ ...run, runId: 'not-a-ulid' }).success).toBe(false);
  });

  it('knows the terminal statuses', () => {
    expect(['succeeded', 'failed', 'cancelled'].every((s) => isTerminalStatus(s as never))).toBe(true);
    expect(isTerminalStatus('formatting')).toBe(false);
  });

  it('coerces list query strings', () => {
    expect(runListQuerySchema.parse({ limit: '5' })).toEqual({ limit: 5 });
    expect(runListQuerySchema.safeParse({ limit: '500' }).success).toBe(false);
  });
});

describe('worker contracts', () => {
  it('parses a job with a null task token (local run)', () => {
    const job = { runId: RUN_ID, env: 'matlab', request: runRequestSchema.parse({}), instancesKey: s3Keys.instanceSet(HASH), processes: null, taskToken: null, table: 'knapsack', bucket: 'knapsack-runs' };
    expect(workerJobSchema.parse(job)).toEqual(job);
    // ADR 0033: the worker agent reads its job with this schema, so images built before it refuse more than 100.
    const big = { ...job, request: { ...job.request, instances: { ...job.request.instances, count: 1000 } } };
    expect(workerJobSchema.parse(big).request.instances.count).toBe(1000);
  });

  it('round-trips progress lines and ignores everything else', () => {
    const event = { instance: 7, algorithm: 'qubo_chz', event: 'done' } as const;
    expect(parseProgressLine(formatProgressLine(event) + '\r')).toEqual(event);
    expect(parseProgressLine('Instance 7: dp 0.1 s')).toBeNull();
    expect(parseProgressLine('@@progress {not json')).toBeNull();
    expect(parseProgressLine('@@progress {"instance":0,"algorithm":"dp","event":"done"}')).toBeNull();
  });
});

describe('keys', () => {
  it('builds the DynamoDB and S3 keys of PLAN §4', () => {
    expect(keys.runPk(RUN_ID)).toBe(`RUN#${RUN_ID}`);
    expect(keys.runsSk(NOW, RUN_ID)).toBe(`${NOW}#${RUN_ID}`);
    expect(s3Keys.job(RUN_ID, 'python')).toBe(`runs/${RUN_ID}/python/job.json`);
    expect(s3Keys.rawShard(RUN_ID, 'matlab', 2)).toBe(`runs/${RUN_ID}/matlab/raw-2.json`);
    expect(s3Keys.runObject(RUN_ID, 'python.json.gz')).toBe(`runs/${RUN_ID}/python.json.gz`);
  });
});

/** The two v3 Knapview fixtures (test/fixtures/v3, also used by Lane B's parity tests). */
const fixtures = ['matlab', 'python'].map((env) => JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/v3', `run-${env}.json`), 'utf8')));
const asV4 = (v3: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ ...structuredClone(v3), schema_version: RUN_SCHEMA_VERSION, ...extra });

describe('run-v4.schema.json', () => {
  const validate = new Ajv2020({ allowUnionTypes: true, allErrors: true }).compile(runV4Schema);
  const errors = () => JSON.stringify(validate.errors?.slice(0, 3));

  it.each([0, 1])('accepts v3 fixture %i as v4, with and without a server block', (i) => {
    expect(validate(asV4(fixtures[i]))).toBe(true);
    const server = {
      run_id: RUN_ID,
      request: runRequestSchema.parse({}),
      code: { benchmark_sha: 'cf928ec', server_version: '0.1.0', image_digest: null },
      vm: { type: 'c7g.xlarge', market: 'spot', vcpus: 4, region: 'eu-west-3' },
      processes: 4,
      phases_s: { queued: 0, instances: 0.4, boot: 41, execution: 180, output: 2 },
    };
    expect(validate(asV4(fixtures[i], { server, instance_set: { hash: HASH } }))).toBe(true);
    expect(validate(asV4(fixtures[i], { server: { ...server, vm: null } }))).toBe(true);
  });

  it('rejects v3 and unknown top-level fields', () => {
    expect(validate(fixtures[0])).toBe(false);
    expect(validate(asV4(fixtures[0], { extra: 1 }))).toBe(false);
  });

  it('needs weights/values unless instance_set.file is set, and forbids them when it is', () => {
    const stripped = asV4(fixtures[1]) as unknown as { instances: Record<string, unknown>[] };
    for (const inst of stripped.instances) {
      delete inst.weights;
      delete inst.values;
    }
    expect(validate(stripped)).toBe(false);
    expect(validate({ ...stripped, instance_set: { hash: HASH, file: 'instances.json.gz' } })).toBe(true);
    expect(validate(asV4(fixtures[1], { instance_set: { hash: HASH, file: 'instances.json.gz' } }))).toBe(false);
    expect(errors()).toContain('not');
  });
});

describe('raw, instance set and manifest files', () => {
  /** Inverse of the output service on a v3 fixture: drop what Node computes (Q28). */
  function rawFromV3(v3: Record<string, any>) {
    return {
      format: 'knapsack-raw',
      format_version: 1,
      project: v3.project,
      created: v3.created,
      environment: v3.environment,
      algorithms: v3.algorithms,
      algorithm_schemas: Object.fromEntries(v3.algorithms.map((a: { id: string }) => [a.id, { entry: {}, config: {}, details: {} }])),
      skipped_algorithms: v3.skipped_algorithms,
      reference_algorithm: v3.reference_algorithm,
      parameters: v3.parameters,
      instance_config: v3.instance_config,
      instances: v3.instances.map((inst: Record<string, any>) => ({
        id: inst.id,
        results: Object.fromEntries(
          Object.entries(inst.results).map(([id, r]: [string, any]) => {
            const { is_optimal: _o, gap_percent: _g, cost_ratio_vs_reference: _c, ...raw } = r;
            return [id, raw];
          }),
        ),
      })),
      timing: { total_time_seconds: v3.summary.total_time_seconds },
    };
  }

  it.each([0, 1])('accepts the raw form of v3 fixture %i and rejects computed fields', (i) => {
    const raw = rawFromV3(fixtures[i]);
    expect(rawFileSchema.safeParse(raw).error?.issues.slice(0, 2)).toBeUndefined();
    raw.instances[0].results.dp.is_optimal = true;
    expect(rawFileSchema.safeParse(raw).success).toBe(false);
  });

  it('accepts the fixture instances as an instance set and checks n', () => {
    const set = {
      format: 'knapsack-instances',
      format_version: 1,
      hash: HASH,
      instance_config: fixtures[0].instance_config,
      instances: fixtures[0].instances.map(({ id, family, n, capacity, weights, values }: Record<string, unknown>) => ({ id, family, n, capacity, weights, values })),
    };
    expect(instanceSetSchema.parse(set).instances).toHaveLength(100);
    set.instances[0].n = 11;
    expect(instanceSetSchema.safeParse(set).success).toBe(false);
  });

  it('accepts a manifest with relative file names only', () => {
    const manifest = { run_id: RUN_ID, created: NOW, request: runRequestSchema.parse({}), files: { matlab: 'matlab.json.gz', python: 'python.json.gz' }, instances: 'instances.json.gz', status: 'succeeded' };
    expect(manifestSchema.parse(manifest)).toEqual(manifest);
    expect(manifestSchema.safeParse({ ...manifest, files: { python: '../x.json.gz' } }).success).toBe(false);
  });
});
