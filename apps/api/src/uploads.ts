import { PROJECTS, s3Keys, type Run, type RunRequest } from '@ks/contracts';
import { gzipJson } from '@ks/output';
import { nowIso } from '@ks/persistence';
import type { Deps } from '../../orchestrator/src/steps';
import { ulid } from './ulid';

/**
 * Store a checked self-contained v4 run file as a succeeded run (ADR 0022): `runs/<id>/<env>.json.gz` + the META and
 * list rows. Used by `POST /runs/uploads` and by the showcase seed (ADR 0028). Returns the new run id.
 */
export async function storeRunFile(deps: Pick<Deps, 'repo' | 'store'>, file: Record<string, unknown>, opts: { fileName: string; owner: string; source: NonNullable<Run['source']> }): Promise<string> {
  const env = file.project === PROJECTS.matlab ? 'matlab' : 'python';
  const { seed, ...instances } = file.instance_config as { seed: number } & RunRequest['instances'];
  // What the file ran, as a request (never re-validated: the server limits apply to new runs, not to uploads).
  const request: RunRequest = {
    environments: [env],
    seed,
    instances,
    algorithms: (file.algorithms as { id: string }[]).map((a) => a.id),
    algorithm_config: {},
  };
  const runId = ulid();
  await deps.store.putGzip(s3Keys.runObject(runId, `${env}.json.gz`), gzipJson(file));
  await deps.repo.create({ runId, version: 1, status: 'succeeded', request, createdAt: nowIso(), createdBy: opts.owner, phases: {}, envs: {}, source: opts.source, fileName: opts.fileName });
  return runId;
}
