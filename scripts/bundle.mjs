#!/usr/bin/env node
// Bundle the tsc-emitted JS (dist/out) into one file per Lambda: dist/lambdas/<app>/index.js (PLAN §3).
// Terraform zips each dist/lambdas/<app> directory with archive_file (infra/modules/lambda).
//   node scripts/bundle.mjs [app ...] [--strict]   --strict fails when an entry was not emitted (CI)
import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const out = join(root, 'dist', 'out');

// One entry per Lambda (PLAN §3, §6). Each file exports `handler` (scripts/check-bundles.mjs).
export const LAMBDAS = {
  api: 'apps/api/src/lambda.js',
  'api-stream': 'apps/api-stream/src/handler.js',
  instances: 'apps/instances/src/handler.js',
  output: 'apps/output/src/handler.js',
  'orchestrator-prepare': 'apps/orchestrator/src/handlers/prepare.js',
  'orchestrator-start-worker': 'apps/orchestrator/src/handlers/start-worker.js',
  'orchestrator-finish': 'apps/orchestrator/src/handlers/finish.js',
  'orchestrator-fail': 'apps/orchestrator/src/handlers/fail.js',
  'orchestrator-cancel': 'apps/orchestrator/src/handlers/cancel.js',
  'orchestrator-janitor': 'apps/orchestrator/src/handlers/janitor.js',
  'orchestrator-cost-guard': 'apps/orchestrator/src/handlers/cost-guard.js',
};

// Everything but `api` is plain TS (PLAN §3): no Nest, small bundles, fast cold start.
export const PLATFORM = new Set(Object.keys(LAMBDAS).filter((app) => app !== 'api'));
// Packages that must never end up in a platform bundle.
const PLATFORM_FORBIDDEN = /[\\/]node_modules[\\/](@nestjs|reflect-metadata|rxjs|express|@codegenie)[\\/]/;

// @aws-sdk/* ships with the nodejs22.x runtime; the rest are optional packages Nest/Swagger require lazily.
// @smithy/* stays bundled: the runtime has it only nested inside its SDK, and aws-xray-sdk-core (Powertools
// Tracer) imports @smithy/service-error-classification directly (D18). scripts/check-bundles.mjs guards this.
const EXTERNAL = [
  '@aws-sdk/*',
  '@nestjs/microservices',
  '@nestjs/microservices/*',
  '@nestjs/websockets',
  '@nestjs/websockets/*',
  '@nestjs/platform-socket.io',
  'class-transformer',
  'class-transformer/*',
  'class-validator',
  '@fastify/*',
  'cache-manager',
];

// Empty tsconfig so esbuild never follows the root `paths` back to the TS sources.
const bundleTsconfig = join(root, 'dist', 'tsconfig.bundle.json');
mkdirSync(dirname(bundleTsconfig), { recursive: true });
writeFileSync(bundleTsconfig, '{ "compilerOptions": {} }\n');

const argv = process.argv.slice(2);
const strict = argv.includes('--strict');
const only = argv.filter((a) => !a.startsWith('-'));
let built = 0;
let failed = false;
for (const [app, entry] of Object.entries(LAMBDAS)) {
  if (only.length && !only.includes(app)) continue;
  const entryPath = join(out, entry);
  if (!existsSync(entryPath)) {
    console.warn(`${strict ? 'missing' : 'skip'} ${app}: ${entry} not emitted`);
    failed ||= strict;
    continue;
  }
  const platform = PLATFORM.has(app);
  const outdir = join(root, 'dist', 'lambdas', app);
  rmSync(outdir, { recursive: true, force: true });
  const result = await build({
    entryPoints: [entryPath],
    outfile: join(outdir, 'index.js'),
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    minify: true,
    // Nest resolves providers by class name; plain handlers don't need it.
    keepNames: !platform,
    // Prefer ESM entry points for plain handlers so zod and the SDK helpers tree-shake.
    ...(platform ? { mainFields: ['module', 'main'] } : {}),
    sourcemap: 'linked',
    external: EXTERNAL,
    tsconfig: bundleTsconfig,
    metafile: true,
    logLevel: 'warning',
    legalComments: 'none',
  });
  if (platform) {
    const leaked = Object.keys(result.metafile.inputs).filter((p) => PLATFORM_FORBIDDEN.test(p));
    if (leaked.length) {
      console.error(`${app}: platform bundle pulled in Nest/Express code, e.g. ${leaked[0]}`);
      failed = true;
    }
  }
  // The api serves GET /api/v1/algorithms from CATALOG_DIR=/var/task/catalog (D10).
  if (app === 'api') {
    const catalog = join(root, 'libs', 'catalog');
    if (existsSync(catalog)) cpSync(catalog, join(outdir, 'catalog'), { recursive: true });
    else {
      console.warn(`${strict ? 'missing' : 'skip'} api catalog: libs/catalog not found (pnpm catalog)`);
      failed ||= strict;
    }
  }
  const js = result.metafile.outputs[Object.keys(result.metafile.outputs).find((k) => k.endsWith('index.js'))]?.bytes ?? 0;
  const bytes = Object.values(result.metafile.outputs).reduce((n, o) => n + (o.bytes ?? 0), 0);
  console.log(`bundled ${app.padEnd(16)} ${(js / 1024).toFixed(0).padStart(5)} KiB js, ${(bytes / 1024).toFixed(0).padStart(5)} KiB incl. map`);
  built++;
}
console.log(`${built} lambda bundle(s) in dist/lambdas`);
if (failed) process.exit(1);
