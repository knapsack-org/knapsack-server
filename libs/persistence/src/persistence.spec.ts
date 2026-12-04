import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient, QueryCommand } from '@aws-sdk/lib-dynamodb';
import { mockClient } from 'aws-sdk-client-mock';
import { runRequestSchema, type Run } from '@ks/contracts';
import { listEntry, RunRepository, RunStatusReader, sseFrame } from '.';

const T0 = '2026-11-20T12:00:00.000Z';
const run = (version: number, status: Run['status']): Run => ({
  runId: '01JDZ8K6Q4N2M3P5R7S9T1V3W5',
  version,
  status,
  request: runRequestSchema.parse({ environments: ['python'], instances: { count: 3 } }),
  createdAt: T0,
  createdBy: 'local-user',
  phases: { queued: { start: T0, end: '2026-11-20T12:00:02.500Z' }, instances: { start: T0, end: null } },
  envs: {},
});

describe('listEntry', () => {
  it('summarises a run for the Server runs table', () => {
    expect(listEntry(run(1, 'queued'))).toEqual({
      runId: '01JDZ8K6Q4N2M3P5R7S9T1V3W5',
      createdAt: T0,
      status: 'queued',
      environments: ['python'],
      instanceCount: 3,
      algorithms: [],
      phasesSeconds: { queued: 2.5 },
    });
  });

  it('carries the use case of the request, never the owner (ADR 0027)', () => {
    const r = run(1, 'succeeded');
    r.request.use_case = 'cargo_loading';
    const entry = listEntry(r);
    expect(entry.useCase).toBe('cargo_loading');
    expect(entry).not.toHaveProperty('createdBy');
  });
});

describe('RunStatusReader', () => {
  it('sends each new version once, heartbeats while quiet, then end; hides createdBy', async () => {
    const sequence = [run(1, 'queued'), run(1, 'queued'), run(2, 'running'), run(2, 'running'), run(3, 'succeeded')];
    let i = 0;
    const reader = new RunStatusReader({ get: async () => sequence[Math.min(i++, sequence.length - 1)] });
    const chunks: string[] = [];
    await reader.stream('x', (c) => chunks.push(c), { pollMs: 1, heartbeatMs: 0 });
    expect(chunks.filter((c) => c.startsWith('id:')).map((c) => c.split('\n')[0])).toEqual(['id: 1', 'id: 2', 'id: 3']);
    expect(chunks).toContain(': ping\n\n');
    expect(chunks.at(-1)).toBe(sseFrame('end', { status: 'succeeded' }));
    expect(chunks.join('')).not.toContain('createdBy');
  });

  it('resumes after Last-Event-ID and ends at once for a finished run', async () => {
    const reader = new RunStatusReader({ get: async () => run(3, 'failed') });
    const chunks: string[] = [];
    await reader.stream('x', (c) => chunks.push(c), { lastVersion: 3, pollMs: 1 });
    expect(chunks).toEqual([sseFrame('end', { status: 'failed' })]);
  });

  it('stops on abort and on a missing run', async () => {
    const controller = new AbortController();
    controller.abort();
    const reader = new RunStatusReader({ get: async () => run(1, 'running') });
    const chunks: string[] = [];
    await reader.stream('x', (c) => chunks.push(c), { signal: controller.signal });
    expect(chunks).toEqual([]);
    await new RunStatusReader({ get: async () => undefined }).stream('x', (c) => chunks.push(c));
    expect(chunks).toEqual([]);
  });
});

describe('RunRepository.activeRunIds', () => {
  it('pages through the list rows and asks only for runs past the queue that have not ended', async () => {
    const doc = mockClient(DynamoDBDocumentClient);
    doc
      .on(QueryCommand)
      .resolvesOnce({ Items: [{ runId: 'a' }], LastEvaluatedKey: { PK: 'RUNS', SK: 'x' } })
      .resolvesOnce({ Items: [{ runId: 'b' }] });
    const repo = new RunRepository(DynamoDBDocumentClient.from(new DynamoDBClient({ region: 'eu-west-3' })), 't');
    expect(await repo.activeRunIds()).toEqual(['a', 'b']);
    const [first, second] = doc.commandCalls(QueryCommand).map((c) => c.args[0].input);
    expect(Object.entries(first.ExpressionAttributeValues ?? {}).filter(([k]) => k !== ':pk').map(([, v]) => v)).toEqual(['preparing', 'starting', 'running', 'formatting']);
    expect(second.ExclusiveStartKey).toEqual({ PK: 'RUNS', SK: 'x' });
    doc.restore();
  });
});
