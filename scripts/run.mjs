#!/usr/bin/env node
// Compile with tsc (decorator metadata intact), then run an emitted entry point.
//   node scripts/run.mjs scripts/local-pipeline [...args]
//   node scripts/run.mjs apps/catalog-api/src/main
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [entry, ...rest] = process.argv.slice(2);
if (!entry) {
  console.error('usage: node scripts/run.mjs <path/without/extension> [...args]');
  process.exit(2);
}

const build = spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs'), '--tsc-only'], { cwd: root, stdio: 'inherit' });
if (build.status !== 0) process.exit(build.status ?? 1);

const target = join(root, 'dist', 'out', `${entry.replace(/\.(ts|js)$/, '')}.js`);
if (!existsSync(target)) {
  console.error(`not found after build: ${target}`);
  process.exit(1);
}
const res = spawnSync(process.execPath, ['--enable-source-maps', target, ...rest], { cwd: root, stdio: 'inherit', env: process.env });
process.exit(res.status ?? 1);
