#!/usr/bin/env node
// `pnpm smoke:local`: one run through the local API (`pnpm dev:api`, worker images built) with a mock token.
//   API_BASE (default http://localhost:8095/api/v1), OIDC_ISSUER (default http://localhost:8085/knapsack), ENVS (default matlab,python),
//   COUNT instances (default 3), OUT: directory for <env>.json (the run files, decoded)
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TextDecoder } from 'node:util';
import { URLSearchParams } from 'node:url';
import { gunzipSync } from 'node:zlib';

const api = process.env.API_BASE ?? 'http://localhost:8095/api/v1';
const issuer = process.env.OIDC_ISSUER ?? 'http://localhost:8085/knapsack';
const environments = (process.env.ENVS ?? 'matlab,python').split(',');

const tokenRes = await fetch(`${issuer}/token`, {
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'knapview-local', client_secret: 'local', scope: 'openid' }),
});
if (!tokenRes.ok) throw new Error(`mock OIDC answered ${tokenRes.status}; run \`pnpm local:up\``);
const auth = { authorization: `Bearer ${(await tokenRes.json()).access_token}` };

// The catalog's algorithms in every environment, without qaoa and qaoa_a10: a local catalog may offer them (dev panel),
// and they stop the run above 20 qubits. Sending no list would let the API store the whole catalog.
const catalogRes = await fetch(`${api}/algorithms`, { headers: auth });
if (!catalogRes.ok) throw new Error(`GET /algorithms answered ${catalogRes.status}`);
const catalog = await catalogRes.json();
const lists = environments.map((env) => (catalog[env]?.algorithms ?? []).map((a) => a.id));
const algorithms = lists[0].filter((id) => !['qaoa', 'qaoa_a10'].includes(id) && lists.every((l) => l.includes(id)));
if (!algorithms.length) throw new Error(`no algorithm offered in ${environments.join(', ')}`);

const started = Date.now();
const created = await fetch(`${api}/runs`, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: JSON.stringify({ environments, algorithms, instances: { count: Number(process.env.COUNT ?? 3) } }) });
if (created.status !== 202) throw new Error(`POST /runs answered ${created.status}: ${await created.text()}`);
const { runId } = await created.json();
console.log(`run ${runId} created`);

// SSE with fetch + a small parser (the same approach as Knapview, P5).
const events = await fetch(`${api}/runs/${runId}/events`, { headers: auth });
const decoder = new TextDecoder();
let buffer = '';
let end;
for await (const chunk of events.body) {
  buffer += decoder.decode(chunk, { stream: true });
  let i;
  while ((i = buffer.indexOf('\n\n')) >= 0) {
    const frame = buffer.slice(0, i);
    buffer = buffer.slice(i + 2);
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.+)$/m.exec(frame)?.[1];
    if (event === 'run') {
      const run = JSON.parse(data);
      const envs = Object.entries(run.envs).map(([env, p]) => `${env} ${p.state} ${p.instancesDone}/${p.instancesTotal}`).join(', ');
      console.log(`${((Date.now() - started) / 1000).toFixed(1).padStart(6)} s  v${run.version} ${run.status}  ${envs}`);
    }
    if (event === 'end') end = JSON.parse(data);
  }
}
if (end?.status !== 'succeeded') throw new Error(`run ended ${end?.status ?? 'without an end event'}`);

for (const env of environments) {
  const res = await fetch(`${api}/runs/${runId}/files/${env}.json.gz`, { headers: { ...auth, 'accept-encoding': 'identity' } });
  const body = Buffer.from(await res.arrayBuffer());
  // fetch may already have decoded the gzip body.
  const file = JSON.parse((body[0] === 0x1f ? gunzipSync(body) : body).toString('utf8'));
  console.log(`${env}: schema ${file.schema_version}, ${file.instances.length} instances, ranking ${file.summary.ranking_by_median_time.join(' < ')}`);
  if (process.env.OUT) {
    mkdirSync(process.env.OUT, { recursive: true });
    writeFileSync(join(process.env.OUT, `${env}.json`), JSON.stringify(file, null, 2));
  }
}
console.log(`smoke ok in ${((Date.now() - started) / 1000).toFixed(1)} s`);
