import { CACHE_CONTROL, CORRELATION_HEADER, ORIGIN_VERIFY_HEADER, ulidSchema } from '@ks/contracts';
import { RunStatusReader, type RunSource } from '@ks/persistence';
import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { bearerToken, type TokenVerifier } from '../../api/src/access';

export interface ResponseStream {
  write(chunk: string): unknown;
  end(): void;
}

export interface StreamDeps {
  runs: RunSource;
  verify: TokenVerifier;
  checkOrigin: (header: string | undefined) => Promise<boolean>;
  /** `awslambda.HttpResponseStream.from`: status + headers before the body. */
  withMetadata: (stream: ResponseStream, metadata: { statusCode: number; headers: Record<string, string> }) => ResponseStream;
  /** Function URL streams last ≤ 15 min (PLAN §17): end earlier, the client resumes with Last-Event-ID. */
  maxDurationMs?: number;
  pollMs?: number;
}

const EVENTS_PATH = /^\/api\/v1\/runs\/([^/]+)\/events$/;

function problem(deps: StreamDeps, stream: ResponseStream, status: number, title: string, detail: string, instance: string): void {
  const out = deps.withMetadata(stream, { statusCode: status, headers: { 'content-type': 'application/problem+json', 'cache-control': CACHE_CONTROL.noStore } });
  out.write(JSON.stringify({ type: 'about:blank', title, status, detail, instance }));
  out.end();
}

/** `GET /api/v1/runs/{id}/events` on the Function URL (P5): origin lock, JWT, then the same SSE as the api. */
export async function handleStream(event: LambdaFunctionURLEvent, stream: ResponseStream, deps: StreamDeps): Promise<void> {
  const path = event.rawPath;
  const headers = event.headers ?? {};
  if (!(await deps.checkOrigin(headers[ORIGIN_VERIFY_HEADER]))) return problem(deps, stream, 403, 'Forbidden', 'Requests must come through the CDN.', path);
  const runId = EVENTS_PATH.exec(path)?.[1];
  if (event.requestContext.http.method !== 'GET' || !runId) return problem(deps, stream, 404, 'Not Found', 'Not found.', path);
  const token = bearerToken(headers.authorization);
  let sub: string;
  try {
    if (!token) throw new Error('no token');
    ({ sub } = await deps.verify(token));
  } catch {
    return problem(deps, stream, 401, 'Unauthorized', 'A valid bearer token is required.', path);
  }
  // Another user's run is 404 like an unknown id (ADR 0027).
  const run = ulidSchema.safeParse(runId).success ? await deps.runs.get(runId) : undefined;
  if (!run || run.createdBy !== sub) return problem(deps, stream, 404, 'Not Found', `Run ${runId} not found.`, path);

  const out = deps.withMetadata(stream, {
    statusCode: 200,
    headers: { 'content-type': 'text/event-stream', 'cache-control': CACHE_CONTROL.privateNoStore, [CORRELATION_HEADER]: event.requestContext.requestId },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.maxDurationMs ?? 14 * 60_000);
  const last = Number(headers['last-event-id']);
  try {
    await new RunStatusReader(deps.runs).stream(runId, (chunk) => out.write(chunk), {
      signal: controller.signal,
      lastVersion: Number.isInteger(last) ? last : undefined,
      pollMs: deps.pollMs,
    });
  } finally {
    clearTimeout(timer);
    out.end();
  }
}
