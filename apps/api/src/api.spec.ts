import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { BadRequestException } from '@nestjs/common';
import { mockClient } from 'aws-sdk-client-mock';
import { PROBLEM_TYPES, ulidSchema } from '@ks/contracts';
import { toProblemDetails } from '@ks/observability';
import { bearerToken, originChecker } from './access';
import { jsonBody, loadCatalog, RequestValidator } from './catalog';
import { ulid } from './ulid';

const validator = new RequestValidator(loadCatalog('test/fixtures/catalog'));
const rejected = (body: unknown) => {
  try {
    validator.validate(body);
  } catch (err) {
    return toProblemDetails(err as BadRequestException);
  }
  throw new Error('accepted');
};

describe('RequestValidator', () => {
  it('fills defaults and accepts known algorithms with valid config', () => {
    expect(validator.validate(undefined).environments).toEqual(['matlab', 'python']);
    // No list = the catalog's algorithms, which a run stores (the benchmarks would otherwise run hidden ones such as qaoa).
    expect(validator.commonAlgorithms(['matlab', 'python'])).toEqual(['bnb', 'dp', 'ilp', 'qubo', 'qubo_chz']);
    const real = new RequestValidator(loadCatalog('libs/catalog')).commonAlgorithms(['python']);
    expect(real).toContain('qubo_a10');
    expect(real).not.toContain('qaoa');
    expect(new RequestValidator({}).commonAlgorithms(['python'])).toBeUndefined();
    expect(validator.validate({ algorithms: ['ilp'], algorithm_config: { ilp: { repeats: 2 }, dp: { repeats: 1 } } }).algorithms).toEqual(['ilp']);
    // Lambda: a raw JSON Buffer body (AWS 400 "Unrecognized keys: 0, 1, …") is parsed; a non-JSON one is a 400.
    expect(validator.validate(Buffer.from(JSON.stringify({ seed: 7 }))).seed).toBe(7);
    expect(rejected(Buffer.from('nope'))).toMatchObject({ status: 400, errors: [{ path: '' }] });
  });

  it('draws a seed when the request has none', () => {
    const seeds = new Set(Array.from({ length: 5 }, () => validator.validate({}).seed));
    expect(seeds.size).toBeGreaterThan(1);
    for (const s of seeds) expect(Number.isInteger(s) && s >= 0 && s <= 2_147_483_646).toBe(true);
  });

  it('bounds ilp.time_limit_s with the real catalog (0 < t <= 300)', () => {
    const real = new RequestValidator(loadCatalog('libs/catalog'));
    expect(() => real.validate({ algorithm_config: { ilp: { time_limit_s: 30 } } })).not.toThrow();
    expect(() => real.validate({ algorithm_config: { ilp: { time_limit_s: 0 } } })).toThrow();
    expect(() => real.validate({ algorithm_config: { ilp: { time_limit_s: 301 } } })).toThrow();
  });

  it('returns a typed problem with field errors', () => {
    expect(rejected({ seed: -1 })).toMatchObject({ type: PROBLEM_TYPES.invalidRequest, status: 400, errors: [{ path: 'seed' }] });
    expect(rejected({ algorithms: ['ilp'], algorithm_config: { bnb: {} } }).errors).toEqual([
      { path: 'algorithm_config.bnb', message: 'bnb is not a selected algorithm' },
      { path: 'algorithm_config.bnb', message: 'bnb is not a selected algorithm' },
    ]);
    expect(rejected({ algorithm_config: { ilp: { repeats: 9 } } }).errors?.[0].path).toBe('algorithm_config.ilp.repeats');
    expect(new RequestValidator({}).validate.bind(new RequestValidator({}), {})).toThrow(BadRequestException);
  });
});

describe('jsonBody (Lambda may hand the body over as a raw Buffer)', () => {
  it('parses a Buffer, passes a parsed body through, refuses a Buffer that is not JSON', () => {
    expect(jsonBody(Buffer.from('{"fileName":"a.json","run":{}}'))).toEqual({ fileName: 'a.json', run: {} });
    expect(jsonBody({ a: 1 })).toEqual({ a: 1 });
    expect(() => jsonBody(Buffer.from('{oops'))).toThrow();
  });
});

describe('access helpers', () => {
  it('makes sortable ULIDs and reads bearer tokens', () => {
    const [a, b] = [ulid(1_700_000_000_000), ulid(1_700_000_000_001)];
    expect(ulidSchema.safeParse(a).success).toBe(true);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
    expect(bearerToken('Bearer abc.def')).toBe('abc.def');
    expect(bearerToken('Basic abc')).toBeUndefined();
  });

  it('checks the origin secret from SSM once, and allows everything when unset', async () => {
    const ssm = mockClient(SSMClient);
    ssm.on(GetParameterCommand).resolves({ Parameter: { Value: 's3cret' } });
    const check = originChecker('/knapsack/origin-verify', 'eu-west-3', ssm as unknown as SSMClient);
    expect(await check('s3cret')).toBe(true);
    expect(await check('wrong!')).toBe(false);
    expect(await check(undefined)).toBe(false);
    expect(ssm.commandCalls(GetParameterCommand)).toHaveLength(1);
    expect(await originChecker(undefined, 'eu-west-3')(undefined)).toBe(true);
  });
});
