import './support/env';
import Ajv2020 from 'ajv/dist/2020';
import request from 'supertest';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { ACCOUNT_RULES, CACHE_CONTROL, keys, manifestSchema, instanceSetSchema, PROBLEM_TYPES, runV4Schema, s3Keys, SHOWCASE_OWNER, SSE_EVENTS, weekEnd, weekOf } from '@ks/contracts';
import { listEntry, nowIso } from '@ks/persistence';
import { RequestValidator } from '../apps/api/src/catalog';
import { storeRunFile } from '../apps/api/src/uploads';
import { ulid } from '../apps/api/src/ulid';
import { cancel, startNext } from '../apps/orchestrator/src/steps';
import { createE2eApp, mockToken, waitFor, type E2eApp } from './support/e2e';

const API = '/api/v1';
let t: E2eApp;
const http = () => request(t.app.getHttpServer());
const auth = () => ({ authorization: `Bearer ${t.token}` });
const post = (body: unknown) => http().post(`${API}/runs`).set(auth()).send(body as object);
const active = async () => (await http().get(`${API}/runs/active`).set(auth()).expect(200)).body as { runId: string | null };
/** A simulation of another user (every mock token is `local-user`), queued as the API does it. */
async function queueAs(sub: string, body: unknown): Promise<string> {
  const request = t.app.get(RequestValidator).validate(body);
  const runId = ulid();
  const now = nowIso();
  await t.deps.repo.create(
    { runId, version: 1, status: 'queued', request, createdAt: now, createdBy: sub, phases: { queued: { start: now, end: null } }, envs: {}, source: 'simulation' },
    await t.deps.repo.userRunId(sub),
  );
  await startNext(t.deps);
  return runId;
}
/** Read a whole SSE response as text (supertest does not buffer text/event-stream by default). */
const text = (res: request.Response, cb: (err: Error | null, body: string) => void) => {
  let body = '';
  res.on('data', (c: Buffer) => (body += c.toString()));
  res.on('end', () => cb(null, body));
};

beforeAll(async () => {
  t = await createE2eApp();
});
afterAll(async () => {
  await t?.close();
});

describe('access', () => {
  it('serves health without a token and refuses runs without a valid one (401 problem+json)', async () => {
    await http().get(`${API}/health`).expect(200, { status: 'ok', version: '0.1.0' });
    const res = await http().get(`${API}/runs`).expect(401);
    expect(res.headers['content-type']).toContain('application/problem+json');
    await http().get(`${API}/algorithms`).set({ authorization: 'Bearer a.b.c' }).expect(401);
    // A signed token of another issuer of the same mock server (no token_use/client_id claims).
    const other = await fetch(`${process.env.OIDC_ISSUER!.replace(/\/knapsack$/, '/other')}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'knapview-local', client_secret: 'local', scope: 'openid' }),
    }).then((r) => r.json() as Promise<{ access_token: string }>);
    await http().get(`${API}/algorithms`).set({ authorization: `Bearer ${other.access_token}` }).expect(401);
    const catalog = await http().get(`${API}/algorithms`).set(auth()).expect(200);
    expect(Object.keys(catalog.body)).toEqual(['matlab', 'python']);
  });
});

describe('validation', () => {
  it.each([
    ['zod limits', { instances: { count: 1001 } }, 'instances.count'],
    ['unknown algorithm', { algorithms: ['nope'] }, 'algorithms'],
    ['config schema (ajv)', { algorithm_config: { dp: { repeats: 2, extra: 1 } } }, 'algorithm_config.dp'],
  ])('rejects %s with 400 invalid-request', async (_name, body, path) => {
    const res = await post(body).expect(400);
    expect(res.body).toMatchObject({ type: PROBLEM_TYPES.invalidRequest, status: 400 });
    expect(res.body.errors.map((e: { path: string }) => e.path)).toContain(path);
  });

  it('rejects a bad cursor and an unknown run', async () => {
    await http().get(`${API}/runs?cursor=bad`).set(auth()).expect(400);
    await http().get(`${API}/runs/01JDZ8K6Q4N2M3P5R7S9T1V3W5`).set(auth()).expect(404);
  });
});

describe('run lifecycle', () => {
  it('runs both envs: SSE through the phases, succeeded, valid v4 files', async () => {
    const created = await post({ instances: { count: 3 } }).expect(202);
    const { runId } = created.body;
    const sse = await http().get(`${API}/runs/${runId}/events`).set(auth()).buffer(true).parse(text).expect(200);
    expect(sse.headers['content-type']).toContain('text/event-stream');
    const events = (sse.body as string).split('\n\n').filter(Boolean);
    const statuses = events.filter((e) => e.includes(`event: ${SSE_EVENTS.run}`)).map((e) => JSON.parse(e.split('data: ')[1]).status);
    expect(statuses.at(-1)).toBe('succeeded');
    expect(new Set(statuses).size).toBeGreaterThan(1);
    expect(events.at(-1)).toBe('event: end\ndata: {"status":"succeeded"}');
    expect(sse.body).not.toContain('createdBy');

    const run = await http().get(`${API}/runs/${runId}`).set(auth()).expect(200);
    expect(run.body).toMatchObject({ status: 'succeeded', envs: { python: { state: 'done', instancesDone: 3 }, matlab: { state: 'done' } } });
    expect(Object.keys(run.body.phases)).toEqual(expect.arrayContaining(['queued', 'instances', 'boot', 'execution', 'output']));
    // The request had no list: the run stores the catalog's, so the workers never run a hidden algorithm.
    expect(run.body.request.algorithms).toEqual(['bnb', 'dp', 'ilp', 'qubo', 'qubo_chz']);
    await http().get(`${API}/runs/${runId}`).set({ ...auth(), 'if-none-match': run.headers.etag }).expect(304);
    expect(await active()).toEqual({ runId: null });

    const validate = new Ajv2020({ allowUnionTypes: true }).compile(runV4Schema);
    for (const env of ['matlab', 'python']) {
      const file = await http().get(`${API}/runs/${runId}/files/${env}.json.gz`).set(auth()).expect(200);
      expect(file.headers['content-encoding']).toBe('gzip');
      expect(validate(file.body)).toBe(true);
      expect(file.body.server).toMatchObject({ run_id: runId, vm: null, processes: 2, code: { benchmark_sha: null } });
      expect(file.body.instances).toHaveLength(3);
    }
    const instances = await http().get(`${API}/runs/${runId}/files/instances.json.gz`).set(auth()).expect(200);
    expect(instanceSetSchema.parse(instances.body).instances).toHaveLength(3);
    const manifest = await http().get(`${API}/runs/${runId}/files/manifest.json`).set(auth()).expect(200);
    expect(manifestSchema.parse(manifest.body).files).toEqual({ matlab: 'matlab.json.gz', python: 'python.json.gz' });
    await http().get(`${API}/runs/${runId}/files/..%2Fx`).set(auth()).expect(404);

    const list = await http().get(`${API}/runs?limit=1`).set(auth()).expect(200);
    expect(list.body.items[0]).toMatchObject({ runId, status: 'succeeded', instanceCount: 3 });
    await http().post(`${API}/runs/${runId}/cancel`).set(auth()).expect(409);

    // ADR 0022: the python file made self-contained (as Knapview downloads it) is uploaded as a new run.
    const py = (await http().get(`${API}/runs/${runId}/files/python.json.gz`).set(auth()).expect(200)).body;
    const byId = new Map(instanceSetSchema.parse(instances.body).instances.map((i) => [i.id, i]));
    const { file: _file, ...instanceSet } = py.instance_set;
    const own = {
      ...py,
      instance_set: instanceSet,
      instances: py.instances.map((i: { id: number }) => ({ ...i, weights: byId.get(i.id)!.weights, values: byId.get(i.id)!.values })),
    };
    const upload = (body: unknown) => http().post(`${API}/runs/uploads`).set(auth()).send(body as object);
    await upload({ fileName: 'bad.json', run: py }).expect(400); // still points at the server's instance set
    await upload({ fileName: 'bad.json', run: { schema_version: 3 } }).expect(400);
    await upload({ fileName: '', run: own }).expect(400);
    const up = await upload({ fileName: 'run-local-python.json', run: own }).expect(201);
    expect(up.body).toEqual({ runId: expect.any(String), status: 'succeeded' });
    expect(await t.deps.repo.userRunId('local-user')).toBe(runId); // an upload never takes the user lock
    const listed = await http().get(`${API}/runs?limit=5`).set(auth()).expect(200);
    expect(listed.body.items[0]).toMatchObject({
      runId: up.body.runId,
      status: 'succeeded',
      source: 'upload',
      fileName: 'run-local-python.json',
      environments: ['python'],
      instanceCount: 3,
    });
    expect(listed.body.items.find((e: { runId: string }) => e.runId === runId).source).toBe('simulation');
    const stored = await http().get(`${API}/runs/${up.body.runId}/files/python.json.gz`).set(auth()).expect(200);
    expect(stored.body).toEqual(own);
  });

  it('queues a run of another user, cancels queued and running runs, then starts the next', async () => {
    t.fake.stepMs = 300;
    const a = (await post({ environments: ['python'], instances: { count: 10 } }).expect(202)).body.runId;
    const small = { environments: ['python'], instances: { count: 2 } };
    const b = await queueAs('other-user', small);
    expect((await t.deps.repo.get(b))!.status).toBe('queued');
    // Another user's run is 404 to this user (ADR 0027); its owner cancels it.
    await http().post(`${API}/runs/${b}/cancel`).set(auth()).expect(404);
    expect((await cancel(t.deps, b))?.status).toBe('cancelled');
    const c = await queueAs('third-user', small);
    await waitFor(t.deps, a, (r) => r.status === 'running');
    await http().post(`${API}/runs/${a}/cancel`).set(auth()).expect(202);
    expect((await waitFor(t.deps, a)).status).toBe('cancelled');
    t.fake.stepMs = 50;
    expect((await waitFor(t.deps, c)).status).toBe('succeeded');
    expect(await t.deps.repo.activeRunId()).toBeUndefined();
  });

  it('allows one simulation per user: 409 while it is queued or running, free again once it ends', async () => {
    t.fake.stepMs = 300;
    const body = { environments: ['python'], instances: { count: 4 } };
    const a = (await post(body).expect(202)).body.runId;
    expect(await active()).toEqual({ runId: a });
    const again = await post(body).expect(409);
    expect(again.body.type).toBe(PROBLEM_TYPES.runInProgress);
    // Another user is not blocked (it waits in the queue behind a).
    const other = await queueAs('other-user', body);
    expect((await t.deps.repo.get(other))!.status).toBe('queued');
    await cancel(t.deps, other);
    await http().post(`${API}/runs/${a}/cancel`).set(auth()).expect(202);
    expect((await waitFor(t.deps, a)).status).toBe('cancelled');
    expect(await active()).toEqual({ runId: null });

    // The lock left on a terminal run counts as free; two requests at once: one 202, one 409.
    t.fake.stepMs = 50;
    const both = await Promise.all([post(body), post(body)]);
    expect(both.map((r) => r.status).sort()).toEqual([202, 409]);
    const won = both.find((r) => r.status === 202)!.body.runId;
    expect(both.find((r) => r.status === 409)!.body.type).toBe(PROBLEM_TYPES.runInProgress);
    expect(await t.deps.repo.userRunId('local-user')).toBe(won);
    expect((await waitFor(t.deps, won)).status).toBe('succeeded');
    expect(await active()).toEqual({ runId: null });
  });

  it('fails a run whose worker fails and releases the lock', async () => {
    t.fake.failEnv = 'matlab';
    const id = (await post({ instances: { count: 2 } }).expect(202)).body.runId;
    const run = await waitFor(t.deps, id);
    t.fake.failEnv = undefined;
    expect(run).toMatchObject({ status: 'failed', error: { code: 'WorkerFailed' } });
    expect(await t.deps.repo.activeRunId()).toBeUndefined();
  });

  it('answers 409 when the queue is full and 503 when runs are disabled', async () => {
    await t.deps.repo.acquireLock('HOLDER');
    const queued: string[] = [];
    for (let i = 0; i < 5; i++) queued.push(await queueAs(`user-${i}`, { environments: ['python'], instances: { count: 1 } }));
    const full = await post({}).expect(409);
    expect(full.body.type).toBe(PROBLEM_TYPES.queueFull);
    for (const id of queued) await cancel(t.deps, id);
    await t.deps.repo.releaseLock('HOLDER');

    await t.deps.repo.setRunsEnabled(false);
    const off = await post({}).expect(503);
    expect(off.body.type).toBe(PROBLEM_TYPES.runsDisabled);
    await t.deps.repo.setRunsEnabled(true);
    expect(await t.deps.repo.queuedCount()).toBe(0);
  });

  it('pages the run list newest first with a cursor', async () => {
    // Other users' rows are filtered out after `limit` (ADR 0027), so pages can be short: follow the cursor to the end.
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: request.Response = await http()
        .get(`${API}/runs?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
        .set(auth())
        .expect(200);
      expect(page.body.items.length).toBeLessThanOrEqual(2);
      ids.push(...page.body.items.map((e: { runId: string }) => e.runId));
      cursor = page.body.nextCursor;
    } while (cursor);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(4);
    expect([...ids].sort().reverse()).toEqual(ids);
  });
});

describe('owner and delete (ADR 0027)', () => {
  /** Every row of the caller's list, following the cursor through short and empty pages. */
  async function allRuns(): Promise<{ runId: string }[]> {
    const out: { runId: string }[] = [];
    let cursor: string | null = null;
    do {
      const res: request.Response = await http()
        .get(`${API}/runs?limit=2${cursor ? `&cursor=${cursor}` : ''}`)
        .set(auth())
        .expect(200);
      out.push(...res.body.items);
      expect(res.body.items.every((e: object) => !('createdBy' in e))).toBe(true);
      cursor = res.body.nextCursor;
    } while (cursor);
    return out;
  }

  it("lists only the caller's runs and answers 404 on another user's run", async () => {
    t.fake.stepMs = 50;
    const theirs = await queueAs('other-user', { environments: ['python'], instances: { count: 1 } });
    expect((await waitFor(t.deps, theirs)).status).toBe('succeeded');
    expect((await allRuns()).map((r) => r.runId)).not.toContain(theirs);
    await http().get(`${API}/runs/${theirs}`).set(auth()).expect(404);
    await http().get(`${API}/runs/${theirs}/events`).set(auth()).expect(404);
    await http().get(`${API}/runs/${theirs}/files/manifest.json`).set(auth()).expect(404);
    await http().post(`${API}/runs/${theirs}/cancel`).set(auth()).expect(404);
    await http().delete(`${API}/runs/${theirs}`).set(auth()).expect(404);
    expect(await t.deps.repo.get(theirs)).toBeDefined();
  });

  it('deletes a finished run (rows and files), refuses one that is not finished', async () => {
    t.fake.stepMs = 300;
    const id = (await post({ environments: ['python'], instances: { count: 4 } }).expect(202)).body.runId;
    const busy = await http().delete(`${API}/runs/${id}`).set(auth()).expect(409);
    expect(busy.body.type).toBe(PROBLEM_TYPES.runNotDeletable);
    t.fake.stepMs = 50;
    expect((await waitFor(t.deps, id)).status).toBe('succeeded');
    expect((await t.deps.store.list(s3Keys.runPrefix(id))).length).toBeGreaterThan(0);

    await http().delete(`${API}/runs/${id}`).set(auth()).expect(204);
    expect(await t.deps.repo.get(id)).toBeUndefined();
    expect(await t.deps.store.list(s3Keys.runPrefix(id))).toEqual([]);
    expect((await allRuns()).map((r) => r.runId)).not.toContain(id);
    await http().get(`${API}/runs/${id}`).set(auth()).expect(404);
    await http().delete(`${API}/runs/${id}`).set(auth()).expect(404);
    // The user lock left on the deleted run counts as free.
    const next = (await post({ environments: ['python'], instances: { count: 1 } }).expect(202)).body.runId;
    expect((await waitFor(t.deps, next)).status).toBe('succeeded');
  });

  it('backfills the owner of list rows written before ADR 0027', async () => {
    t.fake.stepMs = 50;
    const id = (await post({ environments: ['python'], instances: { count: 1 } }).expect(202)).body.runId;
    const run = await waitFor(t.deps, id);
    // The row as it was written before: no createdBy, so it drops out of the list.
    await t.deps.repo.doc.send(new PutCommand({ TableName: t.deps.repo.table, Item: { PK: keys.RUNS_PK, SK: keys.runsSk(run.createdAt, id), ...listEntry(run) } }));
    expect((await allRuns()).map((r) => r.runId)).not.toContain(id);
    expect((await t.deps.repo.listRowsWithoutOwner()).map((r) => r.runId)).toEqual([id]);
    expect(await t.deps.repo.rewriteListRow(id)).toBe(true);
    expect(await t.deps.repo.listRowsWithoutOwner()).toEqual([]);
    expect((await allRuns()).map((r) => r.runId)).toContain(id);
  });
});

describe('account types and credits (ADR 0028)', () => {
  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  const proRun = { environments: ['python'], algorithms: ['dp', 'bnb'], instances: { count: 3 } };
  let pro: string;
  let viewer: string;
  beforeAll(async () => {
    t.fake.stepMs = 50;
    [pro, viewer] = await Promise.all([mockToken('openid pro'), mockToken('openid viewer')]);
  });
  const setUsed = (sub: string, used: number) =>
    t.deps.repo.doc.send(new PutCommand({ TableName: t.deps.repo.table, Item: { PK: keys.userLockPk(sub), SK: keys.creditsSk(weekOf(nowIso())), used } }));

  it('tells each account its type, rules and credits', async () => {
    const admin = (await http().get(`${API}/me`).set(auth()).expect(200)).body;
    expect(admin).toMatchObject({ type: 'administrator', credits: null });
    const me = (await http().get(`${API}/me`).set(as(pro)).expect(200)).body;
    expect(me).toEqual({ type: 'pro', rules: ACCOUNT_RULES.pro, credits: { weekly: 500, used: 0, remaining: 500, resetsAt: weekEnd(weekOf(nowIso())) } });
    expect((await http().get(`${API}/me`).set(as(viewer)).expect(200)).body).toEqual({ type: 'viewer', rules: null, credits: null });
    await http().get(`${API}/me`).expect(401);
  });

  it('refuses runs and uploads to a viewer (403) and requests beyond the account rules (400)', async () => {
    const res = await http().post(`${API}/runs`).set(as(viewer)).send(proRun).expect(403);
    expect(res.body.type).toBe(PROBLEM_TYPES.accountNotAllowed);
    await http().post(`${API}/runs/uploads`).set(as(viewer)).send({ fileName: 'x.json', run: {} }).expect(403);
    const tooMuch = await http()
      .post(`${API}/runs`)
      .set(as(pro))
      .send({ environments: ['matlab', 'python'], computers: { matlab: 'c7g.xlarge-spot', python: 'c7g.4xlarge-spot' }, instances: { count: 101, max_items: 150 } })
      .expect(400);
    expect(tooMuch.body.type).toBe(PROBLEM_TYPES.configNotAllowed);
    expect(tooMuch.body.errors.map((e: { path: string }) => e.path).sort()).toEqual(['algorithms', 'computers.python', 'instances.count', 'instances.max_items']);
  });

  it('charges a pro run on the week, refuses one beyond what is left, refunds a failed run', async () => {
    const ok = (await http().post(`${API}/runs`).set(as(pro)).send(proRun).expect(202)).body.runId;
    const run = await waitFor(t.deps, ok);
    expect(run).toMatchObject({ status: 'succeeded', credits: { week: weekOf(run.createdAt), cost: 3 } });
    expect(await t.deps.repo.creditsUsed('local-pro', weekOf(run.createdAt))).toBe(3);

    await setUsed('local-pro', 498);
    const broke = await http().post(`${API}/runs`).set(as(pro)).send(proRun).expect(409);
    expect(broke.body.type).toBe(PROBLEM_TYPES.creditsExhausted);
    expect(broke.body.detail).toContain('2 are left');
    expect((await http().get(`${API}/me`).set(as(pro)).expect(200)).body.credits).toMatchObject({ used: 498, remaining: 2 });

    await setUsed('local-pro', 100);
    t.fake.failEnv = 'python';
    const failed = (await http().post(`${API}/runs`).set(as(pro)).send(proRun).expect(202)).body.runId;
    expect((await waitFor(t.deps, failed)).status).toBe('failed');
    t.fake.failEnv = undefined;
    expect(await t.deps.repo.creditsUsed('local-pro', weekOf(nowIso()))).toBe(100);
  });

  it('never charges an administrator', async () => {
    const id = (await post({ environments: ['python'], instances: { count: 2 } }).expect(202)).body.runId;
    const run = await waitFor(t.deps, id);
    expect(run.status).toBe('succeeded');
    expect(run.credits).toBeUndefined();
    expect(await t.deps.repo.creditsUsed('local-user', weekOf(run.createdAt))).toBe(0);
  });

  it('serves showcase runs to guests without a token and to every user read only', async () => {
    // A self-contained python file, as an upload would store it.
    const id = (await post({ environments: ['python'], instances: { count: 2 } }).expect(202)).body.runId;
    expect((await waitFor(t.deps, id)).status).toBe('succeeded');
    const py = (await http().get(`${API}/runs/${id}/files/python.json.gz`).set(auth()).expect(200)).body;
    const set = instanceSetSchema.parse((await http().get(`${API}/runs/${id}/files/instances.json.gz`).set(auth()).expect(200)).body);
    const byId = new Map(set.instances.map((i) => [i.id, i]));
    const { file: _file, ...instanceSet } = py.instance_set;
    const own = { ...py, instance_set: instanceSet, instances: py.instances.map((i: { id: number }) => ({ ...i, weights: byId.get(i.id)!.weights, values: byId.get(i.id)!.values })) };
    const showcase = await storeRunFile(t.deps, own, { fileName: 'run-python.json', owner: SHOWCASE_OWNER, source: 'showcase' });

    const guestList = await http().get(`${API}/public/runs`).expect(200);
    expect(guestList.headers['cache-control']).toBe(CACHE_CONTROL.publicList);
    expect(guestList.body.items.map((e: { runId: string }) => e.runId)).toEqual([showcase]);
    expect(guestList.body.items[0]).toMatchObject({ source: 'showcase', fileName: 'run-python.json' });
    await http().get(`${API}/public/runs/${showcase}`).expect(200);
    const file = await http().get(`${API}/public/runs/${showcase}/files/python.json.gz`).expect(200);
    expect(file.headers['cache-control']).toBe(CACHE_CONTROL.publicImmutable);
    expect(file.body).toEqual(own);
    await http().get(`${API}/public/runs/${id}`).expect(404); // a user's run is not public

    for (const token of [t.token, pro, viewer]) {
      const list = await http().get(`${API}/runs?limit=100`).set(as(token)).expect(200);
      expect(list.body.items.map((e: { runId: string }) => e.runId)).toContain(showcase);
      await http().get(`${API}/runs/${showcase}/files/python.json.gz`).set(as(token)).expect(200);
      await http().delete(`${API}/runs/${showcase}`).set(as(token)).expect(404);
      await http().post(`${API}/runs/${showcase}/cancel`).set(as(token)).expect(404);
    }
    expect(await t.deps.repo.get(showcase)).toBeDefined();
  });
});
