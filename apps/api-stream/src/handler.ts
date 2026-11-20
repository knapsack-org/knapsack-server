import { apiEnvSchema, loadConfig } from '@ks/config';
import { createStores } from '@ks/persistence';
import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { joseVerifier, originChecker } from '../../api/src/access';
import { handleStream, type ResponseStream, type StreamDeps } from './stream';

/** The Lambda runtime global for response streaming; absent in plain Node (scripts/check-bundles.mjs). */
declare const awslambda:
  | {
      streamifyResponse(fn: (event: LambdaFunctionURLEvent, stream: ResponseStream) => Promise<void>): (...args: unknown[]) => unknown;
      HttpResponseStream: { from(stream: ResponseStream, metadata: object): ResponseStream };
    }
  | undefined;

let deps: StreamDeps | undefined;

function getDeps(): StreamDeps {
  if (!deps) {
    const config = loadConfig(apiEnvSchema);
    deps = {
      runs: createStores(config).repo,
      verify: joseVerifier(config),
      checkOrigin: originChecker(config.ORIGIN_VERIFY_PARAM, config.AWS_REGION),
      withMetadata: (stream, metadata) => (typeof awslambda === 'undefined' ? stream : awslambda.HttpResponseStream.from(stream, metadata)),
    };
  }
  return deps;
}

const stream = (event: LambdaFunctionURLEvent, responseStream: ResponseStream) => handleStream(event, responseStream, getDeps());

/** Function URL (RESPONSE_STREAM) handler (P5). Outside Lambda it is the plain function (bundle load check). */
export const handler = typeof awslambda === 'undefined' ? stream : awslambda.streamifyResponse(stream);
