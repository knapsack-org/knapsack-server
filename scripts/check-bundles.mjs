#!/usr/bin/env node
// Load every dist/lambdas/<app>/index.js the way Lambda does (D18): the bundle alone in a directory with no
// node_modules above it, and only the runtime-provided @aws-sdk/* resolvable (through NODE_PATH, like
// /var/runtime/node_modules). Fails on a missing module or a missing `handler` export (infra/modules/lambda).
//   node scripts/check-bundles.mjs
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lambdas = join(root, 'dist', 'lambdas');
const sdk = join(root, 'node_modules', '@aws-sdk');

const sandbox = mkdtempSync(join(tmpdir(), 'ks-lambda-'));
const runtimeModules = join(sandbox, 'runtime', 'node_modules');
mkdirSync(join(runtimeModules, '@aws-sdk'), { recursive: true });
// Junctions need no privileges on Windows; elsewhere the type is ignored.
for (const pkg of readdirSync(sdk)) symlinkSync(realpathSync(join(sdk, pkg)), join(runtimeModules, '@aws-sdk', pkg), 'junction');

const probe = `
const mod = require(process.argv[1]);
if (typeof mod.handler !== 'function') { console.error('no handler export'); process.exit(1); }`;

let failed = 0;
const apps = readdirSync(lambdas);
for (const app of apps) {
  const task = join(sandbox, 'task', app);
  cpSync(join(lambdas, app), task, { recursive: true });
  const res = spawnSync(process.execPath, ['-e', probe, join(task, 'index.js')], {
    cwd: task,
    env: { ...process.env, NODE_PATH: runtimeModules, AWS_REGION: process.env.AWS_REGION ?? 'eu-west-3' },
    encoding: 'utf8',
  });
  if (res.status === 0) {
    console.log(`loads    ${app}`);
  } else {
    failed++;
    const reason = (res.stderr.match(/Error: .*|no handler export/) ?? [res.stderr.trim()])[0];
    console.error(`FAILS    ${app}: ${reason}`);
  }
}
rmSync(sandbox, { recursive: true, force: true });
console.log(`${apps.length - failed}/${apps.length} lambda bundle(s) load with only the runtime's @aws-sdk/*`);
if (failed || !apps.length) process.exit(1);
