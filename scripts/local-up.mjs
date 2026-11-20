#!/usr/bin/env node
// `pnpm local:up`: start the compose stack (PLAN §2 local mapping), then create the DynamoDB table and the MinIO bucket.
//   TABLE_NAME (default knapsack), BUCKET_NAME (default knapsack-runs), DYNAMODB_ENDPOINT, S3_ENDPOINT override them.
import { spawnSync } from 'node:child_process';
import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';

const table = process.env.TABLE_NAME ?? 'knapsack';
const bucket = process.env.BUCKET_NAME ?? 'knapsack-runs';
const ddbEndpoint = process.env.DYNAMODB_ENDPOINT ?? 'http://localhost:8001';
const s3Endpoint = process.env.S3_ENDPOINT ?? 'http://localhost:9100';

if (!process.argv.includes('--no-compose')) {
  const up = spawnSync('docker', ['compose', 'up', '-d', '--wait'], { stdio: 'inherit' });
  if (up.status !== 0) process.exit(up.status ?? 1);
}

// Local-only credentials: DynamoDB Local accepts any key, MinIO uses its default account (docker-compose.yml).
const ddb = new DynamoDBClient({ region: 'eu-west-3', endpoint: ddbEndpoint, credentials: { accessKeyId: 'local', secretAccessKey: 'local' } });
const s3 = new S3Client({ region: 'eu-west-3', endpoint: s3Endpoint, forcePathStyle: true, credentials: { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' } });

// The services have no healthchecks: retry until they answer (≤ 60 s).
async function ready(fn) {
  for (let i = 0; ; i++) {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ResourceNotFoundException || err?.name === 'NotFound' || err?.$metadata?.httpStatusCode === 404 || i >= 60) throw err;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

try {
  await ready(() => ddb.send(new DescribeTableCommand({ TableName: table })));
  console.log(`table ${table} exists`);
} catch (err) {
  if (!(err instanceof ResourceNotFoundException)) throw err;
  // Same key schema as libs/persistence ensureTable and infra (PLAN §4).
  await ddb.send(
    new CreateTableCommand({
      TableName: table,
      AttributeDefinitions: [
        { AttributeName: 'PK', AttributeType: 'S' },
        { AttributeName: 'SK', AttributeType: 'S' },
      ],
      KeySchema: [
        { AttributeName: 'PK', KeyType: 'HASH' },
        { AttributeName: 'SK', KeyType: 'RANGE' },
      ],
      BillingMode: 'PAY_PER_REQUEST',
    }),
  );
  console.log(`table ${table} created`);
}

try {
  await ready(() => s3.send(new HeadBucketCommand({ Bucket: bucket })));
  console.log(`bucket ${bucket} exists`);
} catch (err) {
  if (err?.$metadata?.httpStatusCode !== 404) throw err;
  await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  console.log(`bucket ${bucket} created`);
}
ddb.destroy();
s3.destroy();
