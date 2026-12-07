import { randomInt } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BadRequestException } from '@nestjs/common';
import Ajv2020, { type ValidateFunction } from 'ajv/dist/2020';
import {
  describeOutputSchema,
  ENVIRONMENTS,
  PROBLEM_TYPES,
  REFERENCE_ALGORITHM,
  runRequestSchema,
  type AlgorithmCatalog,
  type ProblemDetails,
  type RunRequest,
} from '@ks/contracts';

/** `CATALOG_DIR/catalog.<env>.json` (P6, decisions D9); an environment without a file is not offered. */
export function loadCatalog(dir: string): AlgorithmCatalog {
  const catalog: AlgorithmCatalog = {};
  for (const env of ENVIRONMENTS) {
    const file = join(dir, `catalog.${env}.json`);
    if (existsSync(file)) catalog[env] = describeOutputSchema.parse(JSON.parse(readFileSync(file, 'utf8')));
  }
  return catalog;
}

type FieldErrors = NonNullable<ProblemDetails['errors']>;

export const invalidRequest = (errors: FieldErrors) =>
  new BadRequestException({ type: PROBLEM_TYPES.invalidRequest, message: 'The run request is not valid.', errors });

/** On Lambda (CloudFront → HTTP API → serverless-express) the JSON parser can leave the raw Buffer as the body. */
export function jsonBody(body: unknown): unknown {
  if (!Buffer.isBuffer(body)) return body;
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw invalidRequest([{ path: '', message: 'The body is not JSON.' }]);
  }
}

/** POST /runs validation (PLAN §6): zod RunRequest, then catalog ids, then each merged config against its `config` schema (ajv). */
export class RequestValidator {
  private readonly ajv = new Ajv2020({ allowUnionTypes: true, allErrors: true });
  private readonly compiled = new Map<string, ValidateFunction>();

  constructor(private readonly catalog: AlgorithmCatalog) {}

  validate(body: unknown): RunRequest {
    body = jsonBody(body);
    // The server draws the seed unless the caller pins one; it is stored in the run's request, so the run stays reproducible.
    const given = body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const parsed = runRequestSchema.safeParse({ ...given, seed: given.seed ?? randomInt(0, 2_147_483_647) });
    if (!parsed.success) throw invalidRequest(parsed.error.issues.map((i) => ({ path: i.path.map(String).join('.'), message: i.message })));
    const request = parsed.data;
    const errors: FieldErrors = [];
    for (const env of request.environments) {
      const describe = this.catalog[env];
      if (!describe) {
        errors.push({ path: 'environments', message: `environment ${env} is not available` });
        continue;
      }
      const known = new Set(describe.algorithms.map((a) => a.id));
      const selected = new Set([...(request.algorithms ?? known), REFERENCE_ALGORITHM]);
      for (const id of request.algorithms ?? []) if (!known.has(id)) errors.push({ path: 'algorithms', message: `${env} has no algorithm ${id}` });
      for (const [id, config] of Object.entries(request.algorithm_config)) {
        const entry = describe.algorithms.find((a) => a.id === id);
        if (!entry || !selected.has(id)) {
          errors.push({ path: `algorithm_config.${id}`, message: `${id} is not a selected algorithm` });
          continue;
        }
        const key = `${env}/${id}`;
        if (!this.compiled.has(key)) this.compiled.set(key, this.ajv.compile(describe.algorithm_schemas[id]?.config ?? {}));
        const check = this.compiled.get(key)!;
        if (!check({ ...entry.config, ...config })) {
          for (const e of check.errors ?? []) errors.push({ path: `algorithm_config.${id}${e.instancePath.replaceAll('/', '.')}`, message: `${env}: ${e.message ?? 'invalid'}` });
        }
      }
    }
    if (errors.length) throw invalidRequest(errors);
    return request;
  }

  /**
   * The catalog ids every given environment offers, in catalog order; undefined when none is available. A run stores this
   * list when its request has none: the benchmarks, given no list, run every algorithm they have, hidden ones included.
   */
  commonAlgorithms(envs: RunRequest['environments']): string[] | undefined {
    const lists = envs.flatMap((env) => (this.catalog[env] ? [this.catalog[env].algorithms.map((a) => a.id)] : []));
    const common = lists[0]?.filter((id) => lists.every((l) => l.includes(id)));
    return common?.length ? common : undefined;
  }
}
