import { ConditionalCheckFailedException, TransactionCanceledException } from '@aws-sdk/client-dynamodb';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, TransactWriteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isTerminalStatus, keys, PHASES, RUN_STATUSES, SHOWCASE_OWNER, TTL_ATTRIBUTE, type Run, type RunList, type RunListEntry } from '@ks/contracts';

/** Statuses of a run past the queue that has not ended: it needs a live execution (Step Functions or LocalRunner). */
const ACTIVE_STATUSES = RUN_STATUSES.filter((s) => s !== 'queued' && !isTerminalStatus(s));

const isConflict = (err: unknown) => err instanceof ConditionalCheckFailedException || err instanceof TransactionCanceledException;

/** Seconds per finished phase (Server runs table, W-10). */
export function phaseSeconds(phases: Run['phases']): RunListEntry['phasesSeconds'] {
  const out: RunListEntry['phasesSeconds'] = {};
  for (const p of PHASES) {
    const span = phases[p];
    if (span?.end) out[p] = Math.max(0, (Date.parse(span.end) - Date.parse(span.start)) / 1000);
  }
  return out;
}

export function listEntry(run: Run): RunListEntry {
  return {
    runId: run.runId,
    createdAt: run.createdAt,
    status: run.status,
    environments: run.request.environments,
    instanceCount: run.request.instances.count,
    algorithms: run.request.algorithms ?? [],
    phasesSeconds: phaseSeconds(run.phases),
    ...(run.source && { source: run.source }),
    ...(run.fileName && { fileName: run.fileName }),
    ...(run.request.use_case && { useCase: run.request.use_case }),
  };
}

const encodeCursor = (key: Record<string, unknown> | undefined) => (key ? Buffer.from(JSON.stringify(key)).toString('base64url') : null);
function decodeCursor(cursor: string | undefined): Record<string, unknown> | undefined {
  if (!cursor) return undefined;
  try {
    const key = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    if (key.PK !== keys.RUNS_PK || typeof key.SK !== 'string') throw new Error('bad cursor');
    return { PK: key.PK, SK: key.SK };
  } catch {
    throw new InvalidCursorError();
  }
}

/** `create` refused: the user lock changed since it was read (another simulation of the same user won the race). */
export class UserRunConflictError extends Error {
  constructor() {
    super('the user already has a simulation');
    this.name = 'UserRunConflictError';
  }
}

/** The run changed between the read and the delete; the caller reads it again. */
export class RunChangedError extends Error {
  constructor(runId: string) {
    super(`run ${runId} changed`);
    this.name = 'RunChangedError';
  }
}

/** `create` refused: the run costs more credits than are left this week (ADR 0028). */
export class CreditsExhaustedError extends Error {
  constructor() {
    super('not enough credits left this week');
    this.name = 'CreditsExhaustedError';
  }
}

/** Credit rows expire 5 weeks after their Monday (TTL in seconds). */
const creditsExpiry = (week: string) => Math.floor(Date.parse(`${week}T00:00:00Z`) / 1000) + 35 * 86_400;

export class InvalidCursorError extends Error {
  constructor() {
    super('invalid cursor');
    this.name = 'InvalidCursorError';
  }
}

/** Single-table access for runs, the list, the queue, the lock and the kill switch (PLAN §4). */
export class RunRepository {
  constructor(
    readonly doc: DynamoDBDocumentClient,
    readonly table: string,
  ) {}

  private metaKey = (runId: string) => ({ PK: keys.runPk(runId), SK: keys.META_SK });
  /** `createdBy` is stored for the owner filter of `list` (ADR 0027) and stripped before the row leaves the server. */
  private listRow = (run: Run) => ({ PK: keys.RUNS_PK, SK: keys.runsSk(run.createdAt, run.runId), ...listEntry(run), createdBy: run.createdBy });

  /**
   * META + list row; a queued run also gets a queue row and takes the user lock, on condition that the lock still
   * holds `previousUserRun` (read by the caller, undefined = no lock). Fails if the run exists; a moved lock throws
   * `UserRunConflictError`. Uploads (succeeded) never touch the lock. With `run.credits`, the same transaction adds the
   * cost to the user's week on condition that at most `weeklyCredits` are used after it (`CreditsExhaustedError`).
   */
  async create(run: Run, previousUserRun?: string, weeklyCredits?: number): Promise<void> {
    const queued = run.status === 'queued';
    const charge = run.credits && weeklyCredits !== undefined ? { ...run.credits, max: weeklyCredits - run.credits.cost } : undefined;
    if (charge && charge.max < 0) throw new CreditsExhaustedError();
    const items = [
      { Put: { TableName: this.table, Item: { ...this.metaKey(run.runId), ...run }, ConditionExpression: 'attribute_not_exists(PK)' } },
      { Put: { TableName: this.table, Item: this.listRow(run) } },
      ...(queued ? [{ Put: { TableName: this.table, Item: { PK: keys.QUEUE_PK, SK: keys.queueSk(run.createdAt, run.runId), runId: run.runId } } }] : []),
      ...(charge
        ? [
            {
              Update: {
                TableName: this.table,
                Key: { PK: keys.userLockPk(run.createdBy), SK: keys.creditsSk(charge.week) },
                UpdateExpression: 'ADD used :cost SET #ttl = :ttl',
                ConditionExpression: 'attribute_not_exists(used) OR used <= :max',
                ExpressionAttributeNames: { '#ttl': TTL_ATTRIBUTE },
                ExpressionAttributeValues: { ':cost': charge.cost, ':max': charge.max, ':ttl': creditsExpiry(charge.week) },
              },
            },
          ]
        : []),
      ...(queued
        ? [
            {
              Put: {
                TableName: this.table,
                Item: { PK: keys.userLockPk(run.createdBy), SK: keys.USER_LOCK_SK, runId: run.runId },
                ...(previousUserRun
                  ? { ConditionExpression: 'runId = :prev', ExpressionAttributeValues: { ':prev': previousUserRun } }
                  : { ConditionExpression: 'attribute_not_exists(PK)' }),
              },
            },
          ]
        : []),
    ];
    try {
      await this.doc.send(new TransactWriteCommand({ TransactItems: items }));
    } catch (err) {
      const reasons = err instanceof TransactionCanceledException ? err.CancellationReasons : undefined;
      const failed = (i: number) => reasons?.[i]?.Code === 'ConditionalCheckFailed' || reasons?.[i]?.Code === 'TransactionConflict';
      // The lock is the last item and the charge the one before it.
      if (charge && reasons?.[items.length - 2]?.Code === 'ConditionalCheckFailed') throw new CreditsExhaustedError();
      if (queued && failed(items.length - 1)) throw new UserRunConflictError();
      throw err;
    }
  }

  /** Credits `sub` used in `week` (Monday `YYYY-MM-DD`). */
  async creditsUsed(sub: string, week: string): Promise<number> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { PK: keys.userLockPk(sub), SK: keys.creditsSk(week) }, ConsistentRead: true }));
    return (res.Item?.used as number | undefined) ?? 0;
  }

  /** Give a run's credits back (a run that failed, ADR 0028). */
  async refundCredits(sub: string, credits: NonNullable<Run['credits']>): Promise<void> {
    await this.doc.send(
      new UpdateCommand({
        TableName: this.table,
        Key: { PK: keys.userLockPk(sub), SK: keys.creditsSk(credits.week) },
        UpdateExpression: 'ADD used :back',
        ConditionExpression: 'attribute_exists(used)',
        ExpressionAttributeValues: { ':back': -credits.cost },
      }),
    ).catch((err: unknown) => {
      if (!isConflict(err)) throw err; // the week row expired: nothing to give back
    });
  }

  /** The user's latest simulation (terminal or not), from the user lock. */
  async userRunId(sub: string): Promise<string | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { PK: keys.userLockPk(sub), SK: keys.USER_LOCK_SK }, ConsistentRead: true }));
    return res.Item?.runId as string | undefined;
  }

  async get(runId: string): Promise<Run | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: this.metaKey(runId), ConsistentRead: true }));
    if (!res.Item) return undefined;
    const { PK: _pk, SK: _sk, ...run } = res.Item;
    return run as Run;
  }

  /**
   * Optimistic read-modify-write: `change` gets the current run and returns the next one (or undefined to skip).
   * The write bumps `version` and is conditional on the version read, so concurrent writers (the worker-agent's
   * progress UpdateItem included) retry instead of overwriting each other.
   */
  async update(runId: string, change: (run: Run) => Run | undefined, attempts = 10): Promise<Run | undefined> {
    for (let i = 0; i < attempts; i++) {
      const current = await this.get(runId);
      if (!current) return undefined;
      const next = change(structuredClone(current));
      if (!next) return current;
      const run: Run = { ...next, version: current.version + 1 };
      try {
        await this.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: this.table,
                  Item: { ...this.metaKey(runId), ...run },
                  ConditionExpression: 'version = :v',
                  ExpressionAttributeValues: { ':v': current.version },
                },
              },
              { Put: { TableName: this.table, Item: this.listRow(run) } },
            ],
          }),
        );
        return run;
      } catch (err) {
        if (!isConflict(err)) throw err;
      }
    }
    throw new Error(`run ${runId}: too many concurrent updates`);
  }

  /**
   * The runs of `sub` plus the showcase runs (ADR 0028), newest first (ADR 0027). DynamoDB applies `Limit` before the filter, so a page can hold fewer
   * rows than `limit`, even none, while `nextCursor` is set: callers page until it is null.
   * shortcut: reads every user's rows of the shared `RUNS` partition; move to a per-user partition when users grow.
   */
  async list(sub: string, limit: number, cursor?: string): Promise<RunList> {
    const res = await this.doc.send(
      new QueryCommand({
        TableName: this.table,
        KeyConditionExpression: 'PK = :pk',
        FilterExpression: 'createdBy IN (:sub, :showcase)',
        ExpressionAttributeValues: { ':pk': keys.RUNS_PK, ':sub': sub, ':showcase': SHOWCASE_OWNER },
        ScanIndexForward: false,
        Limit: limit,
        ExclusiveStartKey: decodeCursor(cursor),
      }),
    );
    const items = (res.Items ?? []).map(({ PK: _pk, SK: _sk, createdBy: _by, ...entry }) => entry as RunListEntry);
    return { items, nextCursor: encodeCursor(res.LastEvaluatedKey) };
  }

  /** META and list row in one transaction, on condition that the run is still at the version read (ADR 0027). */
  async delete(run: Pick<Run, 'runId' | 'createdAt' | 'version'>): Promise<void> {
    try {
      await this.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            { Delete: { TableName: this.table, Key: this.metaKey(run.runId), ConditionExpression: 'version = :v', ExpressionAttributeValues: { ':v': run.version } } },
            { Delete: { TableName: this.table, Key: { PK: keys.RUNS_PK, SK: keys.runsSk(run.createdAt, run.runId) } } },
          ],
        }),
      );
    } catch (err) {
      if (isConflict(err)) throw new RunChangedError(run.runId);
      throw err;
    }
  }

  /** List rows without `createdBy` (written before ADR 0027), for the one-off backfill. */
  async listRowsWithoutOwner(): Promise<{ runId: string; createdAt: string }[]> {
    const out: { runId: string; createdAt: string }[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk',
          FilterExpression: 'attribute_not_exists(createdBy)',
          ExpressionAttributeValues: { ':pk': keys.RUNS_PK },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of res.Items ?? []) out.push({ runId: item.runId as string, createdAt: item.createdAt as string });
      start = res.LastEvaluatedKey;
    } while (start);
    return out;
  }

  /**
   * Ids of every run whose list row is past the queue and not ended (`preparing` … `formatting`), all owners.
   * shortcut: pages through the whole `RUNS` partition; used once at local API start (`failOrphanedRuns`).
   */
  async activeRunIds(): Promise<string[]> {
    const out: string[] = [];
    const values = Object.fromEntries(ACTIVE_STATUSES.map((s, i) => [`:s${i}`, s]));
    let start: Record<string, unknown> | undefined;
    do {
      const res = await this.doc.send(
        new QueryCommand({
          TableName: this.table,
          KeyConditionExpression: 'PK = :pk',
          FilterExpression: `#status IN (${Object.keys(values).join(', ')})`,
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: { ':pk': keys.RUNS_PK, ...values },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of res.Items ?? []) out.push(item.runId as string);
      start = res.LastEvaluatedKey;
    } while (start);
    return out;
  }

  /** Rewrite the list row from META (backfill): adds `createdBy` and `useCase`; false when META is gone. */
  async rewriteListRow(runId: string): Promise<boolean> {
    const run = await this.get(runId);
    if (!run) return false;
    await this.doc.send(new PutCommand({ TableName: this.table, Item: this.listRow(run) }));
    return true;
  }

  async queuedCount(): Promise<number> {
    const res = await this.doc.send(
      new QueryCommand({ TableName: this.table, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.QUEUE_PK }, Select: 'COUNT' }),
    );
    return res.Count ?? 0;
  }

  async dequeue(run: Pick<Run, 'runId' | 'createdAt'>): Promise<void> {
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { PK: keys.QUEUE_PK, SK: keys.queueSk(run.createdAt, run.runId) } }));
  }

  /** At most one active run (Q11): conditional put, idempotent for the holder. */
  async acquireLock(runId: string): Promise<boolean> {
    try {
      await this.doc.send(
        new PutCommand({
          TableName: this.table,
          Item: { PK: keys.LOCK_PK, SK: keys.LOCK_SK, runId },
          ConditionExpression: 'attribute_not_exists(PK) OR runId = :id',
          ExpressionAttributeValues: { ':id': runId },
        }),
      );
      return true;
    } catch (err) {
      if (isConflict(err)) return false;
      throw err;
    }
  }

  /** Release only when `runId` holds the lock; true when it was released. */
  async releaseLock(runId: string): Promise<boolean> {
    try {
      await this.doc.send(
        new DeleteCommand({ TableName: this.table, Key: { PK: keys.LOCK_PK, SK: keys.LOCK_SK }, ConditionExpression: 'runId = :id', ExpressionAttributeValues: { ':id': runId } }),
      );
      return true;
    } catch (err) {
      if (isConflict(err)) return false;
      throw err;
    }
  }

  async activeRunId(): Promise<string | undefined> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { PK: keys.LOCK_PK, SK: keys.LOCK_SK }, ConsistentRead: true }));
    return res.Item?.runId as string | undefined;
  }

  /** Oldest queued run that got the lock (removed from the queue), or undefined when none is queued or one is active. */
  async claimNext(): Promise<string | undefined> {
    const res = await this.doc.send(
      new QueryCommand({ TableName: this.table, KeyConditionExpression: 'PK = :pk', ExpressionAttributeValues: { ':pk': keys.QUEUE_PK }, Limit: 1, ConsistentRead: true }),
    );
    const row = res.Items?.[0];
    if (!row || !(await this.acquireLock(row.runId as string))) return undefined;
    await this.doc.send(new DeleteCommand({ TableName: this.table, Key: { PK: row.PK, SK: row.SK } }));
    return row.runId as string;
  }

  /** Kill switch (cost-guard): absent = enabled. */
  async runsEnabled(): Promise<boolean> {
    const res = await this.doc.send(new GetCommand({ TableName: this.table, Key: { PK: keys.CONFIG_PK, SK: keys.RUNS_ENABLED_SK } }));
    return res.Item?.enabled !== false;
  }

  async setRunsEnabled(enabled: boolean): Promise<void> {
    await this.doc.send(new PutCommand({ TableName: this.table, Item: { PK: keys.CONFIG_PK, SK: keys.RUNS_ENABLED_SK, enabled } }));
  }
}
