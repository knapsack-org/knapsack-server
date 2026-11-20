import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import type { ApiEnv } from '@ks/config';
import {
  CACHE_CONTROL,
  INSTANCES_FILE_NAME,
  LIMITS,
  PROBLEM_TYPES,
  runListQuerySchema,
  s3Keys,
  ulidSchema,
  type AlgorithmCatalog,
  type CreateRunResponse,
  type PublicRun,
  type Run,
  type RunList,
} from '@ks/contracts';
import { InvalidCursorError, nowIso, RunStatusReader, toPublicRun } from '@ks/persistence';
import type { Request, Response } from 'express';
import { cancel, NotCancellableError, startNext, type Deps } from '../../orchestrator/src/steps';
import { JwtGuard, type AuthedRequest } from './auth';
import { RequestValidator } from './catalog';
import { API_CONFIG, CATALOG, DEPS } from './tokens';
import { ulid } from './ulid';

/** Downloadable names under `runs/<id>/` (manifest names, PLAN §4). */
const FILE_NAME = /^(matlab\.json\.gz|python\.json\.gz|instances\.json\.gz|manifest\.json)$/;

@Controller('algorithms')
@UseGuards(JwtGuard)
export class AlgorithmsController {
  constructor(@Inject(CATALOG) private readonly catalog: AlgorithmCatalog) {}

  /** The catalog union keyed by environment (P6, decisions D9). */
  @Get()
  list(): AlgorithmCatalog {
    return this.catalog;
  }
}

@Controller('runs')
@UseGuards(JwtGuard)
export class RunsController {
  private readonly reader: RunStatusReader;

  constructor(
    @Inject(DEPS) private readonly deps: Deps,
    @Inject(API_CONFIG) private readonly config: ApiEnv,
    private readonly validator: RequestValidator,
  ) {
    this.reader = new RunStatusReader(deps.repo);
  }

  private async load(id: string): Promise<Run> {
    const run = ulidSchema.safeParse(id).success ? await this.deps.repo.get(id) : undefined;
    if (!run) throw new NotFoundException(`Run ${id} not found.`);
    return run;
  }

  /** 202 queued (then started when the lock is free); 503 runs disabled; 400 invalid; 409 queue full (PLAN §4). */
  @Post()
  @HttpCode(202)
  async create(@Body() body: unknown, @Req() req: AuthedRequest): Promise<CreateRunResponse> {
    const { repo } = this.deps;
    if (!this.config.RUNS_ENABLED || !(await repo.runsEnabled())) {
      throw new ServiceUnavailableException({ type: PROBLEM_TYPES.runsDisabled, message: 'Server runs are disabled.' });
    }
    const request = this.validator.validate(body);
    if ((await repo.queuedCount()) >= LIMITS.maxQueued) {
      throw new ConflictException({ type: PROBLEM_TYPES.queueFull, message: `At most ${LIMITS.maxQueued} runs can wait.` });
    }
    const now = nowIso();
    const runId = ulid();
    await repo.create({ runId, version: 1, status: 'queued', request, createdAt: now, createdBy: req.user!.sub, phases: { queued: { start: now, end: null } }, envs: {} });
    await startNext(this.deps);
    return { runId, status: (await repo.get(runId))?.status ?? 'queued' };
  }

  @Get()
  async list(@Query() query: Record<string, string>, @Res({ passthrough: true }) res: Response): Promise<RunList> {
    const parsed = runListQuerySchema.safeParse(query);
    if (!parsed.success) throw parsed.error;
    res.setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    try {
      return await this.deps.repo.list(parsed.data.limit, parsed.data.cursor);
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new BadRequestException('The cursor is not valid.');
      throw err;
    }
  }

  /** ETag = version; `If-None-Match` → 304 (polling fallback, PLAN §8). */
  @Get(':id')
  async get(@Param('id') id: string, @Req() req: Request, @Res({ passthrough: true }) res: Response): Promise<PublicRun | undefined> {
    const run = await this.load(id);
    const etag = `"${run.version}"`;
    res.setHeader('ETag', etag).setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    if (req.headers['if-none-match'] === etag) {
      res.status(304);
      return undefined;
    }
    return toPublicRun(run);
  }

  /** SSE (P5): `run` per version change, `: ping` every 15 s, `end` on a terminal status; resumes after Last-Event-ID. */
  @Get(':id/events')
  async events(@Param('id') id: string, @Req() req: Request, @Res() res: Response): Promise<void> {
    await this.load(id);
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': CACHE_CONTROL.privateNoStore, Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();
    const controller = new AbortController();
    req.on('close', () => controller.abort());
    const last = Number(req.headers['last-event-id']);
    await this.reader.stream(id, (chunk) => res.write(chunk), { signal: controller.signal, lastVersion: Number.isInteger(last) ? last : undefined });
    res.end();
  }

  @Post(':id/cancel')
  @HttpCode(202)
  async cancel(@Param('id') id: string): Promise<{ runId: string; status: Run['status'] }> {
    await this.load(id);
    try {
      const run = await cancel(this.deps, id);
      return { runId: id, status: run?.status ?? 'cancelled' };
    } catch (err) {
      if (err instanceof NotCancellableError) throw new ConflictException({ type: PROBLEM_TYPES.notCancellable, message: err.message });
      throw err;
    }
  }

  /** Result files as stored: gzip bodies with `Content-Encoding: gzip` (PLAN §4). */
  @Get(':id/files/:name')
  async file(@Param('id') id: string, @Param('name') name: string, @Res() res: Response): Promise<void> {
    await this.load(id);
    const body = FILE_NAME.test(name) ? await this.deps.store.getBytes(s3Keys.runObject(id, name)) : undefined;
    if (!body) throw new NotFoundException(`File ${name} not found.`);
    res.setHeader('Content-Type', 'application/json').setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    if (name.endsWith('.gz')) res.setHeader('Content-Encoding', 'gzip');
    res.setHeader('Content-Disposition', `attachment; filename="${name === INSTANCES_FILE_NAME ? `${id}-instances.json` : name.replace(/\.gz$/, '')}"`);
    res.end(body);
  }
}
