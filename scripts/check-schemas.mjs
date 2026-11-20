#!/usr/bin/env node
// The per-algorithm output schemas must be byte-identical in both benchmark repos (PLAN §5, ADR 0014):
// same algorithm ids, same bytes, canonical JSON (LF, 2-space indent), `entry`/`config`/`details` each compile (ajv 2020).
//   node scripts/check-schemas.mjs [pythonRepoDir] [matlabRepoDir]   defaults: sibling checkouts of this repo
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Ajv2020Module from 'ajv/dist/2020.js';

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [pyArg, mArg] = process.argv.slice(2);
const repos = {
  python: join(resolve(pyArg ?? join(root, '..', 'knapsack-benchmark-python')), 'src', 'knapsack_benchmark', 'algorithms'),
  matlab: join(resolve(mArg ?? join(root, '..', 'knapsack-benchmark-matlab')), 'src', 'algorithms'),
};

const errors = [];
const files = {};
for (const [env, dir] of Object.entries(repos)) {
  if (!existsSync(dir)) {
    console.error(`${env}: ${dir} not found`);
    process.exit(1);
  }
  files[env] = Object.fromEntries(
    readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !/^[._]/.test(d.name))
      .map((d) => [d.name, join(dir, d.name, `kp_algo_${d.name}_output.schema.json`)]),
  );
}

const ajv = new Ajv2020({ allowUnionTypes: true });
const ids = [...new Set([...Object.keys(files.python), ...Object.keys(files.matlab)])].sort();
for (const id of ids) {
  const [py, m] = [files.python[id], files.matlab[id]];
  const missing = Object.entries({ python: py, matlab: m }).filter(([, f]) => !f || !existsSync(f));
  if (missing.length) {
    errors.push(`${id}: no schema file in ${missing.map(([env]) => env).join(', ')}`);
    continue;
  }
  const text = readFileSync(py, 'utf8');
  if (text !== readFileSync(m, 'utf8')) errors.push(`${id}: python and matlab files differ`);
  let schema;
  try {
    schema = JSON.parse(text);
  } catch (e) {
    errors.push(`${id}: invalid JSON (${e.message})`);
    continue;
  }
  if (JSON.stringify(schema, null, 2) + '\n' !== text) errors.push(`${id}: not canonical (LF, 2-space indent, final newline)`);
  for (const part of ['entry', 'config', 'details']) {
    try {
      ajv.compile(schema[part] ?? null);
    } catch (e) {
      errors.push(`${id}.${part}: ${e.message}`);
    }
  }
}

for (const e of errors) console.error(e);
console.log(`${ids.length - new Set(errors.map((e) => e.split(/[.:]/)[0])).size}/${ids.length} algorithm schema(s) identical and valid`);
if (errors.length || !ids.length) process.exit(1);
