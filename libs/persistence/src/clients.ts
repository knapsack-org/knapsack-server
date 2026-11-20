import { CreateTableCommand, DescribeTableCommand, DynamoDBClient, ResourceNotFoundException } from '@aws-sdk/client-dynamodb';
import { CreateBucketCommand, HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

export interface ClientOptions {
  region?: string;
  /** DynamoDB Local / MinIO endpoint; unset on AWS. */
  endpoint?: string;
}

/** Local services accept any key; MinIO's default account is minioadmin (docker-compose.yml, local only). */
const LOCAL_DDB_CREDENTIALS = { accessKeyId: 'local', secretAccessKey: 'local' };
const LOCAL_S3_CREDENTIALS = { accessKeyId: 'minioadmin', secretAccessKey: 'minioadmin' };

/** Document client with `removeUndefinedValues` (NB dynamo-client). Short retries for the 60 s idle drop (PLAN §17). */
export function createDocumentClient(options: ClientOptions = {}): DynamoDBDocumentClient {
  const client = new DynamoDBClient({
    region: options.region ?? process.env.AWS_REGION ?? 'eu-west-3',
    ...(options.endpoint ? { endpoint: options.endpoint, credentials: LOCAL_DDB_CREDENTIALS } : {}),
    maxAttempts: 3,
  });
  return DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true, convertClassInstanceToMap: false } });
}

export function createS3Client(options: ClientOptions = {}): S3Client {
  return new S3Client({
    region: options.region ?? process.env.AWS_REGION ?? 'eu-west-3',
    ...(options.endpoint ? { endpoint: options.endpoint, forcePathStyle: true, credentials: LOCAL_S3_CREDENTIALS } : {}),
    maxAttempts: 3,
  });
}

/** Table `knapsack` (PLAN §4): string PK/SK, on-demand. Terraform mirrors it (TTL `expiresAt` there). Idempotent. */
export async function ensureTable(endpoint: string, tableName: string): Promise<void> {
  const client = new DynamoDBClient({ region: 'eu-west-3', endpoint, credentials: LOCAL_DDB_CREDENTIALS });
  try {
    await client.send(new DescribeTableCommand({ TableName: tableName }));
  } catch (err) {
    if (!(err instanceof ResourceNotFoundException)) throw err;
    await client.send(
      new CreateTableCommand({
        TableName: tableName,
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
  } finally {
    client.destroy();
  }
}

/** Create the bucket in MinIO when missing. */
export async function ensureBucket(endpoint: string, bucket: string): Promise<void> {
  const s3 = createS3Client({ endpoint });
  try {
    await s3.send(new HeadBucketCommand({ Bucket: bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  } finally {
    s3.destroy();
  }
}
