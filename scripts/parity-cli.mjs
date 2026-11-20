#!/usr/bin/env node
// Parity (c), PLAN §14: a server run = the standalone benchmark CLI for the same request (value, weight, feasible,
// items of every result; family, n, capacity of every instance). Steps, with the local stack, `pnpm dev:api` and
// the worker images built:
//   COUNT=12 OUT=<dir> pnpm smoke:local                         → <dir>/<env>.json (server run files)
//   node -e "…" > <dir>/req.json                                 the server's request: <env>.json → .server.request
//   docker run --rm -v <dir>:/work --entrypoint python knapsack-worker-python:local \
//     -m knapsack_benchmark --request /work/req.json --out /work/cli-python
//   docker run --rm -v <dir>:/work -w /opt/benchmark --entrypoint octave-cli knapsack-worker-matlab:local \
//     --quiet --no-init-file --eval "run_benchmark('/work/req.json', '', '/work/cli-matlab');"
//   node scripts/parity-cli.mjs <dir>
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const dir = process.argv[2];
if (!dir) {
  console.error('usage: node scripts/parity-cli.mjs <dir>');
  process.exit(2);
}
const read = (p) => JSON.parse(readFileSync(p, 'utf8'));
let bad = 0;
for (const env of ['matlab', 'python']) {
  if (!existsSync(join(dir, `${env}.json`))) continue;
  const server = read(join(dir, `${env}.json`));
  const raw = new Map(read(join(dir, `cli-${env}`, 'raw.json')).instances.map((i) => [i.id, i]));
  const inst = new Map(read(join(dir, `cli-${env}`, 'instances.json')).instances.map((i) => [i.id, i]));
  const diffs = [];
  if (server.instances.length !== raw.size) diffs.push(`instance count ${server.instances.length} != ${raw.size}`);
  for (const s of server.instances) {
    const c = inst.get(s.id);
    const r = raw.get(s.id);
    if (!c || !r) {
      diffs.push(`#${s.id} missing in the CLI output`);
      continue;
    }
    for (const k of ['family', 'n', 'capacity']) if (s[k] !== c[k]) diffs.push(`#${s.id} ${k} ${s[k]} != ${c[k]}`);
    for (const [id, res] of Object.entries(s.results)) {
      const cr = r.results[id];
      if (!cr) diffs.push(`#${s.id} ${id} missing in the CLI output`);
      else {
        for (const k of ['value', 'weight', 'feasible']) if (res[k] !== cr[k]) diffs.push(`#${s.id} ${id}.${k} ${res[k]} != ${cr[k]}`);
        if (JSON.stringify(res.items) !== JSON.stringify(cr.items)) diffs.push(`#${s.id} ${id}.items differ`);
      }
    }
  }
  const algorithms = Object.keys(server.instances[0]?.results ?? {}).length;
  console.log(`${env}: ${server.instances.length} instances x ${algorithms} algorithms, ${diffs.length} differences${diffs.length ? `: ${diffs.slice(0, 8).join(' | ')}` : ''}`);
  bad += diffs.length;
}
process.exit(bad ? 1 : 0);
