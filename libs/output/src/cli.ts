// `pnpm knapsack-output <dir>` (PLAN §5 step 5): raw.json (or raw-*.json shards) + instances.json → run-<dd-mm-yy-hh-mm>.json (v4, instances embedded).
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { instanceSetSchema, rawFileSchema } from '@ks/contracts';
import { buildRunFile, validateRunFile } from './run-file';

export function formatDir(dir: string): string {
  const read = (name: string): unknown => JSON.parse(readFileSync(join(dir, name), 'utf8'));
  const rawNames = readdirSync(dir).filter((f) => /^raw(-\d+)?\.json$/.test(f));
  if (!rawNames.length) throw new Error(`no raw.json in ${dir}`);
  const raws = rawNames.map((name) => rawFileSchema.parse(read(name)));
  const instanceSet = instanceSetSchema.parse(read('instances.json'));
  const file = buildRunFile({ raws, instanceSet });
  validateRunFile(file, Object.assign({}, ...raws.map((r) => r.algorithm_schemas)));
  const [, y, mo, d, h, mi] = /^\d\d(\d\d)-(\d\d)-(\d\d)T(\d\d):(\d\d)/.exec(String(file.created)) ?? [];
  const out = join(dir, `run-${d}-${mo}-${y}-${h}-${mi}.json`);
  writeFileSync(out, JSON.stringify(file, null, 2) + '\n', 'utf8');
  return out;
}

if (require.main === module) {
  const dir = process.argv[2];
  if (!dir) {
    console.error('usage: knapsack-output <dir with raw.json and instances.json>');
    process.exit(2);
  }
  try {
    console.log(`wrote ${formatDir(resolve(dir))}`);
  } catch (err) {
    console.error(String(err instanceof Error ? err.message : err));
    process.exit(1);
  }
}
