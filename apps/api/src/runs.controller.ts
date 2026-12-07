import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Delete,
  ForbiddenException,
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
  ACCOUNT_RULES,
  accountIssues,
  accountLevel,
  runCost,
  SHOWCASE_OWNER,
  weekEnd,
  weekOf,
  CACHE_CONTROL,
  INSTANCES_FILE_NAME,
  isTerminalStatus,
  LIMITS,
  PROBLEM_TYPES,
  runListQuerySchema,
  s3Keys,
  ulidSchema,
  uploadRunBodySchema,
  type ActiveRunResponse,
  type AlgorithmCatalog,
  type CreateRunResponse,
  type MeResponse,
  type PublicRun,
  type Run,
  type RunList,
} from '@ks/contracts';
import { checkUploadedRunFile, OutputValidationError } from '@ks/output';
import { CreditsExhaustedError, InvalidCursorError, nowIso, RunChangedError, RunStatusReader, toPublicRun, UserRunConflictError } from '@ks/persistence';
import type { Response } from 'express';
import { cancel, NotCancellableError, startNext, type Deps } from '../../orchestrator/src/steps';
import { JwtGuard, type AuthedRequest } from './auth';
import { jsonBody, RequestValidator } from './catalog';
import { API_CONFIG, CATALOG, DEPS } from './tokens';
import { storeRunFile } from './uploads';
import { ulid } from './ulid';

const runInProgress = () =>
  new ConflictException({ type: PROBLEM_TYPES.runInProgress, message: 'You already have a simulation queued or running; it must end first.' });

/** Downloadable names under `runs/<id>/` (manifest names, PLAN §4). */
const FILE_NAME = /^(matlab\.json\.gz|python\.json\.gz|instances\.json\.gz|manifest\.json)$/;

const notAllowed = (message: string) => new ForbiddenException({ type: PROBLEM_TYPES.accountNotAllowed, message });

/** Result files as stored: gzip bodies with `Content-Encoding: gzip` (PLAN §4). */
async function sendFile(deps: Deps, id: string, name: string, res: Response, cacheControl: string): Promise<void> {
  const body = FILE_NAME.test(name) ? await deps.store.getBytes(s3Keys.runObject(id, name)) : undefined;
  if (!body) throw new NotFoundException(`File ${name} not found.`);
  res.setHeader('Content-Type', 'application/json').setHeader('Cache-Control', cacheControl);
  if (name.endsWith('.gz')) res.setHeader('Content-Encoding', 'gzip');
  res.setHeader('Content-Disposition', `attachment; filename="${name === INSTANCES_FILE_NAME ? `${id}-instances.json` : name.replace(/\.gz$/, '')}"`);
  res.end(body);
}

/** A showcase run (ADR 0028), or 404. */
async function loadShowcase(deps: Deps, id: string): Promise<Run> {
  const run = ulidSchema.safeParse(id).success ? await deps.repo.get(id) : undefined;
  if (!run || run.createdBy !== SHOWCASE_OWNER) throw new NotFoundException(`Run ${id} not found.`);
  return run;
}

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

  /**
   * The caller's run, or for reading also a showcase run (ADR 0028); another user's run is 404 like an unknown id,
   * so ids do not leak (ADR 0027). Cancel and delete pass `own`: a showcase run is nobody's to change.
   */
  private async load(id: string, req: AuthedRequest, own = false): Promise<Run> {
    const run = ulidSchema.safeParse(id).success ? await this.deps.repo.get(id) : undefined;
    const readable = run && (run.createdBy === req.user!.sub || (!own && run.createdBy === SHOWCASE_OWNER));
    if (!run || !readable) throw new NotFoundException(`Run ${id} not found.`);
    return run;
  }

  /** The caller's queued or running simulation (from the user lock), if any. */
  private async activeRunOf(sub: string): Promise<string | null> {
    const runId = await this.deps.repo.userRunId(sub);
    const run = runId ? await this.deps.repo.get(runId) : undefined;
    return run && !isTerminalStatus(run.status) ? run.runId : null;
  }

  /**
   * 202 queued (then started when the lock is free); 503 runs disabled; 400 invalid; 403 a viewer (no account type);
   * 400 config-not-allowed beyond the account type's rules; 409 queue full, 409 run in progress when the caller
   * already has a queued or running simulation (one per user), 409 credits-exhausted (ADR 0028).
   */
  @Post()
  @HttpCode(202)
  async create(@Body() body: unknown, @Req() req: AuthedRequest): Promise<CreateRunResponse> {
    const { repo } = this.deps;
    if (!this.config.RUNS_ENABLED || !(await repo.runsEnabled())) {
      throw new ServiceUnavailableException({ type: PROBLEM_TYPES.runsDisabled, message: 'Server runs are disabled.' });
    }
    const request = this.validator.validate(body);
    const level = accountLevel(req.user!.groups);
    if (level === 'viewer') throw notAllowed('Your account cannot run simulations: ask for a pro or premium account.');
    const rules = ACCOUNT_RULES[level];
    const errors = accountIssues(rules, request);
    if (errors.length) throw new BadRequestException({ type: PROBLEM_TYPES.configNotAllowed, message: 'The run asks more than your account allows.', errors });
    // After the account check, which asks for a list when the account has blocked algorithms.
    request.algorithms ??= this.validator.commonAlgorithms(request.environments);
    const sub = req.user!.sub;
    const previous = await repo.userRunId(sub);
    const held = previous ? await repo.get(previous) : undefined;
    if (held && !isTerminalStatus(held.status)) throw runInProgress();
    if ((await repo.queuedCount()) >= LIMITS.maxQueued) {
      throw new ConflictException({ type: PROBLEM_TYPES.queueFull, message: `At most ${LIMITS.maxQueued} runs can wait.` });
    }
    const now = nowIso();
    const runId = ulid();
    const weekly = rules.weeklyCredits ?? undefined;
    const credits = weekly === undefined ? undefined : { week: weekOf(now), cost: runCost(request) };
    try {
      await repo.create(
        { runId, version: 1, status: 'queued', request, createdAt: now, createdBy: sub, phases: { queued: { start: now, end: null } }, envs: {}, source: 'simulation', ...(credits && { credits }) },
        previous,
        weekly,
      );
    } catch (err) {
      // Another request of the same user took the lock between the read and the write (double click, two tabs).
      if (err instanceof UserRunConflictError) throw runInProgress();
      if (err instanceof CreditsExhaustedError && credits) {
        const left = Math.max(0, weekly! - (await repo.creditsUsed(sub, credits.week)));
        throw new ConflictException({
          type: PROBLEM_TYPES.creditsExhausted,
          message: `This run costs ${credits.cost} credits; ${left} are left this week (renewed ${weekEnd(credits.week)}).`,
        });
      }
      throw err;
    }
    await startNext(this.deps);
    return { runId, status: (await repo.get(runId))?.status ?? 'queued' };
  }

  /**
   * 201: a run file from the user's computer, stored as a succeeded run of source `upload` with a new id (ADR 0022):
   * `runs/<id>/<env>.json.gz` + the META and list rows. 400 when the file is not a self-contained v4 run file.
   */
  @Post('uploads')
  @HttpCode(201)
  async upload(@Body() body: unknown, @Req() req: AuthedRequest): Promise<CreateRunResponse> {
    if (accountLevel(req.user!.groups) === 'viewer') throw notAllowed('Your account cannot upload run files: ask for a pro or premium account.');
    const parsed = uploadRunBodySchema.safeParse(jsonBody(body));
    if (!parsed.success) throw parsed.error;
    const { fileName, run: file } = parsed.data;
    try {
      checkUploadedRunFile(file);
    } catch (err) {
      if (err instanceof OutputValidationError) throw new BadRequestException({ type: PROBLEM_TYPES.invalidRequest, message: err.message });
      throw err;
    }
    const runId = await storeRunFile(this.deps, file, { fileName, owner: req.user!.sub, source: 'upload' });
    return { runId, status: 'succeeded' };
  }

  /** `{runId}` of the caller's queued or running simulation, or null (Knapview locks its run form with it). */
  @Get('active')
  async active(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<ActiveRunResponse> {
    res.setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    return { runId: await this.activeRunOf(req.user!.sub) };
  }

  /** The caller's runs only (ADR 0027); a page may be short or empty while `nextCursor` is set. */
  @Get()
  async list(@Query() query: Record<string, string>, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<RunList> {
    const parsed = runListQuerySchema.safeParse(query);
    if (!parsed.success) throw parsed.error;
    res.setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    try {
      return await this.deps.repo.list(req.user!.sub, parsed.data.limit, parsed.data.cursor);
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new BadRequestException('The cursor is not valid.');
      throw err;
    }
  }

  /** ETag = version; `If-None-Match` → 304 (polling fallback, PLAN §8). */
  @Get(':id')
  async get(@Param('id') id: string, @Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<PublicRun | undefined> {
    const run = await this.load(id, req);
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
  async events(@Param('id') id: string, @Req() req: AuthedRequest, @Res() res: Response): Promise<void> {
    await this.load(id, req);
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
  async cancel(@Param('id') id: string, @Req() req: AuthedRequest): Promise<{ runId: string; status: Run['status'] }> {
    await this.load(id, req, true);
    try {
      const run = await cancel(this.deps, id);
      return { runId: id, status: run?.status ?? 'cancelled' };
    } catch (err) {
      if (err instanceof NotCancellableError) throw new ConflictException({ type: PROBLEM_TYPES.notCancellable, message: err.message });
      throw err;
    }
  }

  /**
   * 204: the caller's terminal run is gone for good (ADR 0027): META and list row first, then `runs/<id>/` in S3 (an
   * object left by a failed cleanup has no META, so no route reaches it). 409 while the run is not terminal.
   */
  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string, @Req() req: AuthedRequest): Promise<void> {
    const run = await this.load(id, req, true);
    const refuse = (message: string) => new ConflictException({ type: PROBLEM_TYPES.runNotDeletable, message });
    if (!isTerminalStatus(run.status)) throw refuse('Only a finished run can be deleted: cancel it first.');
    try {
      await this.deps.repo.delete(run);
    } catch (err) {
      if (err instanceof RunChangedError) throw refuse('The run changed while it was being deleted; try again.');
      throw err;
    }
    await this.deps.store.deletePrefix(s3Keys.runPrefix(id));
  }

  /** Result files as stored (PLAN §4); showcase runs too (ADR 0028). */
  @Get(':id/files/:name')
  async file(@Param('id') id: string, @Param('name') name: string, @Req() req: AuthedRequest, @Res() res: Response): Promise<void> {
    await this.load(id, req);
    await sendFile(this.deps, id, name, res, CACHE_CONTROL.privateNoStore);
  }
}

/** `GET /me` (ADR 0028): the caller's account type, its rules and this week's credits. */
@Controller('me')
@UseGuards(JwtGuard)
export class MeController {
  constructor(@Inject(DEPS) private readonly deps: Deps) {}

  @Get()
  async me(@Req() req: AuthedRequest, @Res({ passthrough: true }) res: Response): Promise<MeResponse> {
    res.setHeader('Cache-Control', CACHE_CONTROL.privateNoStore);
    const type = accountLevel(req.user!.groups);
    if (type === 'viewer') return { type, rules: null, credits: null };
    const rules = ACCOUNT_RULES[type];
    if (rules.weeklyCredits === null) return { type, rules, credits: null };
    const week = weekOf(nowIso());
    const used = await this.deps.repo.creditsUsed(req.user!.sub, week);
    return { type, rules, credits: { weekly: rules.weeklyCredits, used, remaining: Math.max(0, rules.weeklyCredits - used), resetsAt: weekEnd(week) } };
  }
}

/** Showcase runs for guests (ADR 0028): read only, no token, cacheable by CloudFront. */
@Controller('public/runs')
export class PublicRunsController {
  constructor(@Inject(DEPS) private readonly deps: Deps) {}

  @Get()
  async list(@Query() query: Record<string, string>, @Res({ passthrough: true }) res: Response): Promise<RunList> {
    const parsed = runListQuerySchema.safeParse(query);
    if (!parsed.success) throw parsed.error;
    res.setHeader('Cache-Control', CACHE_CONTROL.publicList);
    try {
      return await this.deps.repo.list(SHOWCASE_OWNER, parsed.data.limit, parsed.data.cursor);
    } catch (err) {
      if (err instanceof InvalidCursorError) throw new BadRequestException('The cursor is not valid.');
      throw err;
    }
  }

  @Get(':id')
  async get(@Param('id') id: string, @Res({ passthrough: true }) res: Response): Promise<PublicRun> {
    const run = await loadShowcase(this.deps, id);
    res.setHeader('Cache-Control', CACHE_CONTROL.publicImmutable);
    return toPublicRun(run);
  }

  @Get(':id/files/:name')
  async file(@Param('id') id: string, @Param('name') name: string, @Res() res: Response): Promise<void> {
    await loadShowcase(this.deps, id);
    await sendFile(this.deps, id, name, res, CACHE_CONTROL.publicImmutable);
  }
}
