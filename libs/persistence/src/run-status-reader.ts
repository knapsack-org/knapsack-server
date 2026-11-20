import { isTerminalStatus, publicRunSchema, SSE_EVENTS, SSE_HEARTBEAT_MS, STATUS_POLL_MS, type PublicRun, type Run } from '@ks/contracts';

export interface RunSource {
  get(runId: string): Promise<Run | undefined>;
}

export interface StreamOptions {
  /** `Last-Event-ID`: versions up to this one were already sent. */
  lastVersion?: number;
  signal?: AbortSignal;
  pollMs?: number;
  heartbeatMs?: number;
}

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => (clearTimeout(timer), resolve()), { once: true });
  });

export const toPublicRun = (run: Run): PublicRun => publicRunSchema.parse(run);

/** One SSE frame (`id:` = item version, PLAN P5). */
export const sseFrame = (event: string, data: unknown, id?: number) => `${id === undefined ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
export const SSE_COMMENT = ': ping\n\n';

/** Polls DynamoDB (1 s) and reports a run whenever its `version` changes; shared by `api` (@Sse) and `api-stream` (P5). */
export class RunStatusReader {
  constructor(private readonly source: RunSource) {}

  /** Yields the run on every version change after `lastVersion`, `null` when nothing changed for `heartbeatMs`; ends after a terminal status. */
  async *changes(runId: string, options: StreamOptions = {}): AsyncGenerator<Run | null> {
    const { signal, pollMs = STATUS_POLL_MS, heartbeatMs = SSE_HEARTBEAT_MS } = options;
    let last = options.lastVersion ?? 0;
    let quietSince = Date.now();
    while (!signal?.aborted) {
      const run = await this.source.get(runId);
      if (!run) return;
      if (run.version > last) {
        last = run.version;
        quietSince = Date.now();
        yield run;
      } else if (Date.now() - quietSince >= heartbeatMs) {
        quietSince = Date.now();
        yield null;
      }
      if (isTerminalStatus(run.status)) return;
      await sleep(pollMs, signal);
    }
  }

  /** Writes `run` events, heartbeat comments and a final `end` event (on a terminal status) to `write`. */
  async stream(runId: string, write: (chunk: string) => void, options: StreamOptions = {}): Promise<void> {
    let status: Run['status'] | undefined;
    for await (const run of this.changes(runId, options)) {
      if (!run) {
        write(SSE_COMMENT);
        continue;
      }
      status = run.status;
      write(sseFrame(SSE_EVENTS.run, toPublicRun(run), run.version));
    }
    if (!status) status = (await this.source.get(runId))?.status;
    if (status && isTerminalStatus(status)) write(sseFrame(SSE_EVENTS.end, { status }));
  }
}
