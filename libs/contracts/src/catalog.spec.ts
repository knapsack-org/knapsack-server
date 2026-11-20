import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import Ajv2020 from 'ajv/dist/2020';
import { algorithmCatalogSchema, runRequestSchema, runV4Schema, workerEnvSchema } from '.';

const v3 = JSON.parse(readFileSync(join(__dirname, '../../../test/fixtures/v3/run-python.json'), 'utf8'));

describe('decisions D9 contracts', () => {
  it('parses a catalog keyed by environment (describe output)', () => {
    const describe = {
      project: v3.project,
      environment: v3.environment,
      algorithms: v3.algorithms,
      algorithm_schemas: Object.fromEntries(v3.algorithms.map((a: { id: string }) => [a.id, { $schema: 'https://json-schema.org/draft/2020-12/schema', entry: {}, config: {}, details: {} }])),
    };
    expect(Object.keys(algorithmCatalogSchema.parse({ python: describe }).python!.algorithm_schemas)).toEqual(v3.algorithms.map((a: { id: string }) => a.id));
    expect(algorithmCatalogSchema.safeParse({ julia: describe }).success).toBe(false);
  });

  it('accepts a null benchmark_sha in the server block', () => {
    const validate = new Ajv2020({ allowUnionTypes: true }).compile(runV4Schema);
    const server = {
      run_id: '01JDZ8K6Q4N2M3P5R7S9T1V3W5',
      request: runRequestSchema.parse({}),
      code: { benchmark_sha: null, server_version: '0.1.0', image_digest: null },
      vm: null,
      processes: 4,
      phases_s: { queued: 0, instances: 0.1, boot: 2, execution: 60, output: null },
    };
    expect(validate({ ...v3, schema_version: 4, server })).toBe(true);
    expect(validate({ ...v3, schema_version: 4, server: { ...server, code: { ...server.code, benchmark_sha: 'not-hex' } } })).toBe(false);
  });

  it('checks the worker environment', () => {
    const env = workerEnvSchema.parse({ JOB_URI: 's3://knapsack-runs-lane-a/runs/01JDZ8K6Q4N2M3P5R7S9T1V3W5/matlab/job.json', S3_ENDPOINT: 'http://host.docker.internal:9100' });
    expect(env.AWS_REGION).toBe('eu-west-3');
    expect(workerEnvSchema.safeParse({ JOB_URI: 's3://b/elsewhere/job.json' }).success).toBe(false);
  });
});
