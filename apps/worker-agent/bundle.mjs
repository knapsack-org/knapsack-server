#!/usr/bin/env node
// Bundle the tsc-emitted worker-agent (dist/out, `node scripts/build.mjs --tsc-only` first) into dist/agent.mjs, the one
// file both worker images run (PLAN §6, P1). NB bundle settings (scripts/bundle.mjs), except: ESM, and the AWS SDK is
// bundled too, since the images have no runtime-provided @aws-sdk/*.
import { build } from 'esbuild';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsconfig = join(root, 'dist', 'tsconfig.agent.json');
mkdirSync(dirname(tsconfig), { recursive: true });
writeFileSync(tsconfig, '{ "compilerOptions": {} }\n'); // never follow the root `paths` back to the TS sources

const result = await build({
  entryPoints: [join(root, 'dist', 'out', 'apps', 'worker-agent', 'src', 'main.js')],
  outfile: join(root, 'dist', 'agent.mjs'),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  minify: true,
  mainFields: ['module', 'main'],
  // CJS dependencies call require() for Node built-ins, which an ESM bundle has to provide
  banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
  tsconfig,
  metafile: true,
  logLevel: 'warning',
  legalComments: 'none',
});
const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + o.bytes, 0);
console.log(`bundled worker-agent ${(bytes / 1024).toFixed(0)} KiB → dist/agent.mjs`);
