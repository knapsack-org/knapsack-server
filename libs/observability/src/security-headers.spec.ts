import { CONTENT_SECURITY_POLICY, SECURITY_HEADERS } from '@ks/contracts';
import type { Request, Response } from 'express';
import { securityHeaders } from './security-headers';

function run(middleware: ReturnType<typeof securityHeaders>, path: string): { headers: Record<string, string>; nextCalls: number } {
  const headers: Record<string, string> = {};
  const res = { setHeader: (name: string, value: string) => (headers[name] = value) } as unknown as Response;
  let nextCalls = 0;
  middleware({ path } as Request, res, () => nextCalls++);
  return { headers, nextCalls };
}

describe('securityHeaders', () => {
  it('sets every security header and the CSP, then calls next', () => {
    const { headers, nextCalls } = run(securityHeaders(), '/api/v1/views/value-explorer');
    expect(headers).toEqual({ ...SECURITY_HEADERS, 'content-security-policy': CONTENT_SECURITY_POLICY });
    expect(nextCalls).toBe(1);
  });

  it('leaves the CSP out only where the predicate says so', () => {
    const middleware = securityHeaders((path) => path.startsWith('/api/docs'));
    expect(run(middleware, '/api/docs').headers).toEqual(SECURITY_HEADERS);
    expect(run(middleware, '/api/v1/health').headers['content-security-policy']).toBe(CONTENT_SECURITY_POLICY);
  });
});
