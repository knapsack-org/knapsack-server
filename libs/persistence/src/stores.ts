import { createDocumentClient, createS3Client } from './clients';
import { ObjectStore } from './object-store';
import { RunRepository } from './run-repository';

export interface StoreConfig {
  AWS_REGION: string;
  DYNAMODB_ENDPOINT?: string;
  S3_ENDPOINT?: string;
  TABLE_NAME: string;
  BUCKET_NAME: string;
}

export interface Stores {
  repo: RunRepository;
  store: ObjectStore;
}

/** The run repository and the object store of one service, from its config (endpoint overrides locally). */
export function createStores(config: StoreConfig): Stores {
  return {
    repo: new RunRepository(createDocumentClient({ region: config.AWS_REGION, endpoint: config.DYNAMODB_ENDPOINT }), config.TABLE_NAME),
    store: new ObjectStore(createS3Client({ region: config.AWS_REGION, endpoint: config.S3_ENDPOINT }), config.BUCKET_NAME),
  };
}

export const nowIso = (): string => new Date().toISOString();
