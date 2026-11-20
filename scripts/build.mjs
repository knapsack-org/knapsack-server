#!/usr/bin/env node
// Build (PLAN §3 build rule): tsc emits JS with decorator metadata to dist/out, then esbuild bundles
// that emitted JS per Lambda (scripts/bundle.mjs). Never esbuild the TS sources.
//   node scripts/build.mjs             tsc + lib links + bundle
//   node scripts/build.mjs --tsc-only  tsc + lib links (for scripts/run.mjs)
//   node scripts/build.mjs --clean     wipe dist first
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const args = new Set(process.argv.slice(2));
// Every libs/<name>/src is a lib; the lanes add theirs without editing this file.
const LIBS = readdirSync(join(root, 'libs')).filter((d) => existsSync(join(root, 'libs', d, 'src')));

function run(cmd, cmdArgs) {
  const res = spawnSync(cmd, cmdArgs, { cwd: root, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

if (args.has('--clean')) rmSync(join(root, 'dist'), { recursive: true, force: true });

run(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', 'tsconfig.build.json']);

// Make `@ks/<lib>` resolvable from the emitted JS (Node and esbuild both walk up to dist/out/node_modules).
for (const lib of LIBS) {
  const dir = join(root, 'dist', 'out', 'node_modules', '@ks', lib);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'index.js'), `module.exports = require('../../../libs/${lib}/src/index.js');\n`);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `@ks/${lib}`, main: 'index.js' }) + '\n');
}

if (!args.has('--tsc-only')) run(process.execPath, [join(root, 'scripts', 'bundle.mjs')]);
