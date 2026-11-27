// Plan 2 smoke on AWS without a Cognito user: create a run the way `POST /api/v1/runs` does after sign-in, start it on
// the deployed state machine, follow it, then print the phases and, per environment, boot and compute times.
//   AWS_PROFILE=… BUCKET_NAME=knapsack-runs-<account> STATE_MACHINE_ARN=… [COUNT=3] [ENVS=matlab,python]
//   [REQUEST_FILE=req.json: a whole run request instead, e.g. to rerun a run; checked as POST /runs checks it]
//   node scripts/run.mjs scripts/smoke-aws
import { readFileSync } from 'node:fs';
import { loadConfig, orchestratorEnvSchema } from '@ks/config';
import { isTerminalStatus, rawFileSchema, runRequestSchema, s3Keys, type Environment } from '@ks/contracts';
import { nowIso } from '@ks/persistence';
import { loadCatalog, RequestValidator } from '../apps/api/src/catalog';
import { ulid } from '../apps/api/src/ulid';
import { createDeps } from '../apps/orchestrator/src/deps';
import { startNext } from '../apps/orchestrator/src/steps';

async function main(): Promise<number> {
  const d = createDeps(loadConfig(orchestratorEnvSchema), { local: false });
  const request = process.env.REQUEST_FILE
    ? new RequestValidator(loadCatalog('libs/catalog')).validate(JSON.parse(readFileSync(process.env.REQUEST_FILE, 'utf8')))
    : runRequestSchema.parse({
        environments: (process.env.ENVS ?? 'matlab,python').split(','),
        instances: { count: Number(process.env.COUNT ?? 3) },
      });
  const runId = ulid();
  const now = nowIso();
  await d.repo.create({ runId, version: 1, status: 'queued', request, createdAt: now, createdBy: 'smoke-aws', phases: { queued: { start: now, end: null } }, envs: {} }, await d.repo.userRunId('smoke-aws'));
  const started = await startNext(d);
  console.log(`run ${runId} created; startNext → ${started ?? 'nothing (another run is active or runs are disabled)'}`);

  let run = await d.repo.get(runId);
  let last = '';
  while (run && !isTerminalStatus(run.status)) {
    await new Promise((r) => setTimeout(r, 10_000));
    run = await d.repo.get(runId);
    const line = `${run?.status} ${Object.entries(run?.envs ?? {}).map(([e, p]) => `${e}:${p?.state} ${p?.instancesDone}/${p?.instancesTotal} ${p?.vm ? `${p.vm.type}/${p.vm.market}` : ''}`).join(' ')}`;
    if (line !== last) console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
    last = line;
  }
  if (!run) throw new Error(`run ${runId} disappeared`);
  const secs = (s?: { start: string; end: string | null }) => (s?.end ? ((Date.parse(s.end) - Date.parse(s.start)) / 1000).toFixed(1) : '–');
  console.log(`status ${run.status}${run.error ? ` (${run.error.code}: ${run.error.message})` : ''}`);
  console.log(`phases s: ${Object.entries(run.phases).map(([p, s]) => `${p} ${secs(s ?? undefined)}`).join(', ')}`);
  for (const env of run.request.environments as Environment[]) {
    const p = run.envs[env];
    const keys = (await d.store.list(`${s3Keys.runPrefix(runId)}${env}/`)).filter((k) => /\/raw-\d+\.json$/.test(k));
    const shards = await Promise.all(keys.map(async (k) => rawFileSchema.parse(await d.store.getJson(k)).timing.total_time_seconds));
    const boot = p?.startedAt && run.phases.boot ? ((Date.parse(p.startedAt) - Date.parse(run.phases.boot.start)) / 1000).toFixed(0) : '–';
    console.log(`${env}: vm ${p?.vm ? `${p.vm.type} ${p.vm.market}` : '–'}, processes ${p?.processes}, boot → running ${boot} s, compute (slowest chunk) ${shards.length ? Math.max(...shards).toFixed(0) : '–'} s`);
  }
  return run.status === 'succeeded' ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
