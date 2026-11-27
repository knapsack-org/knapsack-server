// Plain TS (no Nest): shared by `api` and the `api-stream` platform bundle.
import { timingSafeEqual } from 'node:crypto';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';
import { GROUPS_CLAIM } from '@ks/contracts';

/** Checks an access token and returns its subject and Cognito groups (ADR 0028). */
export type TokenVerifier = (token: string) => Promise<{ sub: string; groups: string[] }>;

export interface OidcConfig {
  OIDC_ISSUER: string;
  OIDC_JWKS_URL?: string;
  OIDC_CLIENT_ID: string;
}

/**
 * jose against the issuer's JWKS (P4, PLAN §9). Cognito access tokens carry no `aud`: check `token_use=access` and
 * `client_id` instead (the mock OIDC issues the same claims, decisions D2).
 */
export function joseVerifier(config: OidcConfig): TokenVerifier {
  const jwksUrl = config.OIDC_JWKS_URL ?? `${config.OIDC_ISSUER}${config.OIDC_ISSUER.includes('cognito-idp') ? '/.well-known/jwks.json' : '/jwks'}`;
  let jwks: ReturnType<typeof import('jose', { with: { 'resolution-mode': 'import' } })['createRemoteJWKSet']> | undefined;
  return async (token) => {
    // jose 6 is ESM-only: a dynamic import keeps this module CommonJS (esbuild bundles it, jest maps it).
    const jose = await import('jose');
    jwks ??= jose.createRemoteJWKSet(new URL(jwksUrl));
    const { payload } = await jose.jwtVerify(token, jwks, { issuer: config.OIDC_ISSUER });
    if (payload.token_use !== 'access' || payload.client_id !== config.OIDC_CLIENT_ID || !payload.sub) throw new Error('not an access token of this client');
    const groups = payload[GROUPS_CLAIM];
    return { sub: payload.sub, groups: Array.isArray(groups) ? groups.filter((g): g is string => typeof g === 'string') : [] };
  };
}

/** The token of an `Authorization: Bearer …` header, or undefined. */
export const bearerToken = (header: string | undefined): string | undefined => /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header ?? '')?.[1];

/**
 * Origin lock (Q16): with ORIGIN_VERIFY_PARAM set, requests must carry the CloudFront secret in `x-origin-verify`,
 * read once per container from SSM (a failed read is retried). Unset = no check (local).
 */
export function originChecker(paramName: string | undefined, region: string, ssm: Pick<SSMClient, 'send'> = new SSMClient({ region })) {
  let secret: Promise<Buffer> | undefined;
  return async (header: string | string[] | undefined): Promise<boolean> => {
    if (!paramName) return true;
    secret ??= ssm
      .send(new GetParameterCommand({ Name: paramName, WithDecryption: true }))
      .then((r) => Buffer.from(r.Parameter?.Value ?? ''))
      .catch((err: unknown) => {
        secret = undefined;
        throw err;
      });
    const expected = await secret;
    const got = Buffer.from(typeof header === 'string' ? header : '');
    return expected.length > 0 && got.length === expected.length && timingSafeEqual(got, expected);
  };
}
