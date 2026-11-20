import { BadRequestException, HttpException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { problemDetailsSchema } from '@ks/contracts';
import { z } from 'zod';
import { ProblemDetailsFilter, toProblemDetails } from './problem-details';
import { CorrelationIdInterceptor, resolveCorrelationId } from './correlation';
import { PowertoolsNestLogger } from './nest-logger';

describe('toProblemDetails', () => {
  it('maps zod errors and nestjs-zod validation exceptions to 400 with errors[]', () => {
    const zodError = z.object({ provider: z.string().regex(/^[a-z]+$/) }).safeParse({ provider: 'X' }).error!;
    const direct = toProblemDetails(zodError, '/api/v1/x');
    expect(problemDetailsSchema.parse(direct)).toMatchObject({ status: 400, title: 'Bad Request', instance: '/api/v1/x', errors: [{ path: 'provider' }] });
    const wrapped = Object.assign(new BadRequestException('Validation failed'), { getZodError: () => zodError });
    expect(toProblemDetails(wrapped).errors).toHaveLength(1);
    expect(toProblemDetails({ getZodError: () => ({ issues: [{}] }) }).errors).toEqual([{ path: '', message: 'Invalid value' }]);
  });

  it('keeps HttpException statuses and hides 5xx details and unknown errors', () => {
    expect(toProblemDetails(new NotFoundException('Model x is not tracked.'))).toMatchObject({ status: 404, title: 'Not Found', detail: 'Model x is not tracked.' });
    expect(toProblemDetails(new HttpException({ message: ['a', 'b'] }, 422)).detail).toBe('a; b');
    expect(toProblemDetails(new HttpException('plain', 405))).toMatchObject({ status: 405, detail: 'plain' });
    expect(toProblemDetails(new HttpException({ other: 1 }, 409)).detail).toBe('Http Exception');
    expect(toProblemDetails(new InternalServerErrorException('db password leaked'))).toMatchObject({ status: 500, detail: null });
    expect(toProblemDetails(new Error('secret stack'))).toEqual({ type: 'about:blank', title: 'Internal Server Error', status: 500, detail: 'An unexpected error occurred.', instance: undefined });
  });
});

function fakeHttp(headers: Record<string, string | string[]> = {}, headersSent = false) {
  const res = {
    headersSent,
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as string | undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    setHeader(name: string, value: string) {
      this.headers[name.toLowerCase()] = value;
      return this;
    },
    send(body: string) {
      this.body = body;
      return this;
    },
    once: jest.fn(),
  };
  const req = { headers, path: '/api/v1/x', method: 'GET' };
  const host = { switchToHttp: () => ({ getRequest: () => req, getResponse: () => res }), getType: () => 'http' };
  return { req, res, host };
}

const logger = () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), appendKeys: jest.fn() });

describe('ProblemDetailsFilter', () => {
  it('writes problem+json with the correlation id and no-store', () => {
    const { res, host } = fakeHttp({ 'x-correlation-id': 'abc-1' });
    const log = logger();
    new ProblemDetailsFilter(log as never).catch(new NotFoundException('nope'), host as never);
    expect(res.statusCode).toBe(404);
    expect(res.headers).toMatchObject({ 'content-type': 'application/problem+json', 'cache-control': 'no-store', 'x-correlation-id': 'abc-1' });
    expect(JSON.parse(res.body!)).toMatchObject({ status: 404, correlationId: 'abc-1' });
    expect(log.info).toHaveBeenCalled();
  });

  it('logs 5xx as errors and leaves a response that was already sent alone', () => {
    const { res, host } = fakeHttp({}, true);
    const log = logger();
    new ProblemDetailsFilter(log as never).catch(new Error('boom'), host as never);
    expect(log.error).toHaveBeenCalled();
    expect(res.body).toBeUndefined();
  });
});

describe('correlation id', () => {
  it('uses a valid header, else a uuid, and memoizes it on the request', () => {
    expect(resolveCorrelationId({ headers: { 'x-correlation-id': 'ok-1' } } as never)).toBe('ok-1');
    expect(resolveCorrelationId({ headers: { 'x-correlation-id': ['ok-2', 'x'] } } as never)).toBe('ok-2');
    const req = { headers: { 'x-correlation-id': 'bad value\n' } };
    const id = resolveCorrelationId(req as never);
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveCorrelationId(req as never)).toBe(id);
  });

  it('sets the header, appends the log key and logs on finish', () => {
    const { res, host } = fakeHttp({ 'x-correlation-id': 'c-9' });
    const log = logger();
    const next = { handle: jest.fn(() => 'observable') };
    expect(new CorrelationIdInterceptor(log as never).intercept(host as never, next as never)).toBe('observable');
    expect(res.headers['x-correlation-id']).toBe('c-9');
    expect(log.appendKeys).toHaveBeenCalledWith({ correlationId: 'c-9' });
    (res.once.mock.calls[0] as [string, () => void])[1]();
    expect(log.info).toHaveBeenCalledWith('request completed', expect.objectContaining({ status: 200, correlationId: 'c-9' }));
    const rpc = { getType: () => 'rpc' };
    expect(new CorrelationIdInterceptor(log as never).intercept(rpc as never, next as never)).toBe('observable');
  });
});

describe('PowertoolsNestLogger', () => {
  it('forwards every level with the Nest context', () => {
    const log = logger();
    const nest = new PowertoolsNestLogger(log as never);
    nest.log('hello', 'Ctx');
    nest.error('bad', 'trace', 'Ctx');
    nest.warn('w');
    nest.debug('d', { a: 1 });
    nest.verbose('v');
    expect(log.info).toHaveBeenCalledWith('hello', { nestContext: 'Ctx' });
    expect(log.error).toHaveBeenCalledWith('bad', { nestContext: 'Ctx', details: ['trace'] });
    expect(log.warn).toHaveBeenCalledWith('w', {});
    expect(log.debug).toHaveBeenCalledWith('d', { params: [{ a: 1 }] });
    expect(log.debug).toHaveBeenCalledTimes(2);
  });
});
