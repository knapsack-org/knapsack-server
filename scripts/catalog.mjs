#!/usr/bin/env node
// Algorithm catalog (P6): `docker run <worker image> describe` → libs/catalog/catalog.<env>.json, checked against
// describeOutputSchema (libs/contracts). The API serves the union at GET /api/v1/algorithms.
//   node scripts/catalog.mjs [env ...]   images knapsack-worker-<env>:local, or WORKER_IMAGE_PYTHON / WORKER_IMAGE_MATLAB
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const build = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs'), '--tsc-only'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);
const { describeOutputSchema, ENVIRONMENTS, PROJECTS } = createRequire(import.meta.url)(join(root, 'dist', 'out', 'libs', 'contracts', 'src', 'index.js'));

// qaoa and qaoa_a10 stop a run on any instance above 20 qubits (nearly all of them), so the site does not offer them.
const HIDDEN = new Set(['qaoa', 'qaoa_a10']);
const envs = process.argv.slice(2).length ? process.argv.slice(2) : ENVIRONMENTS;
const out = join(root, 'libs', 'catalog');
mkdirSync(out, { recursive: true });
let failed = false;
for (const env of envs) {
  const image = process.env[`WORKER_IMAGE_${env.toUpperCase()}`] ?? `knapsack-worker-${env}:local`;
  const res = spawnSync('docker', ['run', '--rm', image, 'describe'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  let describe;
  try {
    if (res.status !== 0) throw new Error(`exit ${res.status}: ${res.stderr.trim()}`);
    describe = JSON.parse(res.stdout);
    const parsed = describeOutputSchema.safeParse(describe);
    if (!parsed.success) throw new Error(parsed.error.message);
    if (parsed.data.project !== PROJECTS[env]) throw new Error(`project ${parsed.data.project}, expected ${PROJECTS[env]}`);
  } catch (e) {
    console.error(`${env}: docker run ${image} describe: ${e.message}`);
    failed = true;
    continue;
  }
  describe.algorithms = describe.algorithms.filter((a) => !HIDDEN.has(a.id));
  for (const id of HIDDEN) delete describe.algorithm_schemas[id];
  writeFileSync(join(out, `catalog.${env}.json`), JSON.stringify(describe, null, 2) + '\n');
  console.log(`${env}: ${describe.algorithms.length} algorithms (${describe.environment.interpreter} ${describe.environment.version}) → libs/catalog/catalog.${env}.json`);
}
if (failed) process.exit(1);
