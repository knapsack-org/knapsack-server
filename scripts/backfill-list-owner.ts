// One-off (ADR 0027): list rows written before the owner filter have no `createdBy` (and no `useCase`), so they would
// drop out of every user's `GET /runs`. Rewrite each from its META row. Safe to run twice: rows that have an owner
// are skipped. DRY_RUN=1 only counts.
//   AWS_PROFILE=… TABLE_NAME=knapsack BUCKET_NAME=… [DRY_RUN=1] node scripts/run.mjs scripts/backfill-list-owner
//   locally: DYNAMODB_ENDPOINT=http://localhost:8001 TABLE_NAME=… BUCKET_NAME=… node scripts/run.mjs scripts/backfill-list-owner
import { commonEnvSchema, loadConfig } from '@ks/config';
import { createStores } from '@ks/persistence';

async function main(): Promise<number> {
  const { repo } = createStores(loadConfig(commonEnvSchema));
  const rows = await repo.listRowsWithoutOwner();
  console.log(`${rows.length} list rows without an owner`);
  if (process.env.DRY_RUN) return 0;
  let done = 0;
  let orphans = 0;
  for (const row of rows) {
    if (await repo.rewriteListRow(row.runId)) done++;
    else {
      orphans++;
      console.warn(`no META for ${row.runId} (${row.createdAt}): row left as is`);
    }
  }
  console.log(`rewritten ${done}, without META ${orphans}`);
  return 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
