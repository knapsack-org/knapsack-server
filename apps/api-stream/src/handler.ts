import { apiEnvSchema, loadConfig } from '@ks/config';
import { createStores } from '@ks/persistence';
import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { joseVerifier, originChecker } from '../../api/src/access';
import { handleStream, type ResponseStream, type StreamDeps } from './stream';

/** The Lambda runtime global for response streaming; absent (or partial, some libs stub it) in plain Node. */
declare const awslambda:
  | {
      streamifyResponse?(fn: (event: LambdaFunctionURLEvent, stream: ResponseStream) => Promise<void>): (...args: unknown[]) => unknown;
      HttpResponseStream?: { from(stream: ResponseStream, metadata: object): ResponseStream };
    }
  | undefined;
// `typeof` is the only safe read of an undeclared global.
const runtime = typeof awslambda === 'undefined' ? undefined : awslambda;

let deps: StreamDeps | undefined;

function getDeps(): StreamDeps {
  if (!deps) {
    const config = loadConfig(apiEnvSchema);
    deps = {
      runs: createStores(config).repo,
      verify: joseVerifier(config),
      checkOrigin: originChecker(config.ORIGIN_VERIFY_PARAM, config.AWS_REGION),
      withMetadata: (stream, metadata) => (runtime?.HttpResponseStream ? runtime.HttpResponseStream.from(stream, metadata) : stream),
    };
  }
  return deps;
}

const stream = (event: LambdaFunctionURLEvent, responseStream: ResponseStream) => handleStream(event, responseStream, getDeps());

/** Function URL (RESPONSE_STREAM) handler (P5). Outside Lambda it is the plain function (bundle load check). */
export const handler = runtime?.streamifyResponse ? runtime.streamifyResponse(stream) : stream;
