// Showcase runs for guests (ADR 0028): store self-contained v4 run files as read-only runs owned by `public`, as
// `POST /runs/uploads` does. A file whose name is already a showcase run is skipped, so it is safe to run twice.
// DRY_RUN=1 only checks the files and lists what would be stored.
//   AWS_PROFILE=… TABLE_NAME=knapsack BUCKET_NAME=… [DRY_RUN=1] node scripts/run.mjs scripts/seed-showcase <run.json>…
//   locally: DYNAMODB_ENDPOINT=http://localhost:8001 S3_ENDPOINT=http://localhost:9100 TABLE_NAME=… BUCKET_NAME=… node scripts/run.mjs scripts/seed-showcase <run.json>…
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { commonEnvSchema, loadConfig } from '@ks/config';
import { SHOWCASE_OWNER } from '@ks/contracts';
import { checkUploadedRunFile } from '@ks/output';
import { createStores } from '@ks/persistence';
import { storeRunFile } from '../apps/api/src/uploads';

async function main(files: string[]): Promise<number> {
  if (!files.length) {
    console.error('usage: seed-showcase <run.json>…');
    return 2;
  }
  const stores = createStores(loadConfig(commonEnvSchema));
  const existing = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await stores.repo.list(SHOWCASE_OWNER, 100, cursor);
    for (const row of page.items) if (row.source === 'showcase' && row.fileName) existing.add(row.fileName);
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  for (const path of files) {
    const fileName = basename(path);
    const file = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    checkUploadedRunFile(file); // throws with the reason when the file is not a self-contained v4 run file
    if (existing.has(fileName)) {
      console.log(`${fileName}: already a showcase run, skipped`);
      continue;
    }
    if (process.env.DRY_RUN) {
      console.log(`${fileName}: valid, would be stored`);
      continue;
    }
    const runId = await storeRunFile(stores, file, { fileName, owner: SHOWCASE_OWNER, source: 'showcase' });
    console.log(`${fileName}: stored as ${runId}`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
