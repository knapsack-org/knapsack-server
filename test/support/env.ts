// Imported first by every e2e spec, before any app module reads its config (NB test/support/env.ts).
// Compose stack (`pnpm local:up`): DynamoDB Local :8001, MinIO :9100, mock OIDC :8085. Names unique to Lane B + process.
process.env.DYNAMODB_ENDPOINT ??= 'http://localhost:8001';
process.env.S3_ENDPOINT ??= 'http://localhost:9100';
process.env.AWS_REGION ??= 'eu-west-3';
process.env.TABLE_NAME = `knapsack-e2e-lane-b-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
process.env.BUCKET_NAME = 'knapsack-e2e-lane-b';
process.env.LOCAL = '1';
process.env.CATALOG_DIR = 'test/fixtures/catalog';
process.env.LOG_LEVEL ??= 'ERROR';
process.env.OIDC_ISSUER ??= 'http://localhost:8085/knapsack';
process.env.OIDC_CLIENT_ID ??= 'knapview-local';
export {};
