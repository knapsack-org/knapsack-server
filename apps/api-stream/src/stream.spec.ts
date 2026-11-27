import { runRequestSchema, type Run } from '@ks/contracts';
import type { LambdaFunctionURLEvent } from 'aws-lambda';
import { handleStream, type ResponseStream, type StreamDeps } from './stream';

const RUN_ID = '01JDZ8K6Q4N2M3P5R7S9T1V3W5';
const T0 = '2026-11-20T12:00:00.000Z';
const run = (version: number, status: Run['status']): Run => ({
  runId: RUN_ID,
  version,
  status,
  request: runRequestSchema.parse({}),
  createdAt: T0,
  createdBy: 'local-user',
  phases: {},
  envs: {},
});

const event = (path: string, headers: Record<string, string> = { authorization: 'Bearer good' }) =>
  ({ rawPath: path, headers, requestContext: { requestId: 'r-1', http: { method: 'GET' } } }) as unknown as LambdaFunctionURLEvent;

/** A fake Lambda response stream that records metadata and chunks. */
function fakeStream() {
  const out = { status: 0, headers: {} as Record<string, string>, body: '', ended: false };
  const stream: ResponseStream = { write: (c) => (out.body += c), end: () => (out.ended = true) };
  return { out, stream };
}

function deps(runs: Run[], overrides: Partial<StreamDeps> = {}): { deps: StreamDeps; out: ReturnType<typeof fakeStream>['out']; stream: ResponseStream } {
  const { out, stream } = fakeStream();
  let i = 0;
  return {
    out,
    stream,
    deps: {
      runs: { get: async () => runs[Math.min(i++, runs.length - 1)] },
      verify: async (t) => {
        if (t !== 'good') throw new Error('bad');
        return { sub: 'local-user', groups: [] };
      },
      checkOrigin: async () => true,
      withMetadata: (s, m) => ((out.status = m.statusCode), (out.headers = m.headers), s),
      pollMs: 1,
      ...overrides,
    },
  };
}

describe('api-stream', () => {
  it('streams run events until end', async () => {
    const t = deps([run(1, 'running'), run(1, 'running'), run(2, 'succeeded')]);
    await handleStream(event(`/api/v1/runs/${RUN_ID}/events`), t.stream, t.deps);
    expect(t.out.status).toBe(200);
    expect(t.out.headers['content-type']).toBe('text/event-stream');
    expect(t.out.body).toContain('id: 2\nevent: run\n');
    expect(t.out.body.endsWith('event: end\ndata: {"status":"succeeded"}\n\n')).toBe(true);
    expect(t.out.ended).toBe(true);
  });

  it.each([
    ['no token', event(`/api/v1/runs/${RUN_ID}/events`, {}), {}, 401],
    ['bad token', event(`/api/v1/runs/${RUN_ID}/events`, { authorization: 'Bearer bad' }), {}, 401],
    ['wrong origin', event(`/api/v1/runs/${RUN_ID}/events`), { checkOrigin: async () => false }, 403],
    ['other path', event('/api/v1/runs'), {}, 404],
    ['unknown run', event('/api/v1/runs/01JDZ8K6Q4N2M3P5R7S9T1V3W6/events'), { runs: { get: async () => undefined } }, 404],
    ["another user's run", event(`/api/v1/runs/${RUN_ID}/events`), { runs: { get: async () => ({ ...run(1, 'running'), createdBy: 'other-user' }) } }, 404],
  ])('rejects %s as problem+json', async (_name, e, overrides, status) => {
    const t = deps([run(1, 'running')], overrides as Partial<StreamDeps>);
    await handleStream(e, t.stream, t.deps);
    expect(t.out.status).toBe(status);
    expect(JSON.parse(t.out.body)).toMatchObject({ status });
  });
});
