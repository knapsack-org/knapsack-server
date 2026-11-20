# knapsack-server

Node.js micro-services that run the knapsack benchmarks ([GNU Octave](https://github.com/knapsack-org/knapsack-benchmark-matlab) and [Python](https://github.com/knapsack-org/knapsack-benchmark-python)) on demand for [Knapview](https://github.com/knapsack-org/knapview), with live progress (SSE) and a Node output formatter that writes `schema_version` 4 run files.

**Status:** plan 1, Phase 0 (bootstrap). Only `libs/contracts`, `libs/observability`, the tooling and the local stack exist; the services arrive with the Phase 1 lanes.

The plan, decisions and design notes live in the project vault, not in this repo:
`C:\Vaults\knapsack\docs\shared\knapsack-server\plan.md` (source of truth), `decisions.md` (deviations), lane briefs `lane-a.md` … `lane-c.md`, and ADRs `context/decisions/0013-knapsack-server-architecture.md`, `0014-benchmark-run-request-raw-output.md`.

## Layout (plan §3)

| Path | What |
|---|---|
| `libs/contracts` | zod contracts (run request, run, list entry, worker job, raw results v1, instance set, progress line, manifest, API, DynamoDB/S3 keys) and `schemas/run-v4.schema.json` (JSON Schema 2020-12). Changed by the orchestrator only. |
| `libs/observability` | Powertools logger/tracer, problem+json filter, correlation id, security headers (copied from NexusBench, no metrics) |
| `apps/*`, other `libs/*` | Phase 1 lanes |
| `images/spike` | Phase 0 base-image spike (decisions D1); the worker images go in `images/worker-*` |
| `test/fixtures/v3` | the two v3 Knapview fixtures (parity tests) |

Tooling is copied from NexusBench `backend-services` (NB D1–D4, D12, D18): Nest 11, TypeScript 5.9, ESLint 9, Jest 30, tsc then esbuild, one bundle per Lambda (`scripts/bundle.mjs`; each entry exports `handler`, checked by `scripts/check-bundles.mjs`). Imports use `@ks/<lib>`; every `libs/<name>/src` is a lib.

## Commands

Node 22 (`.nvmrc`), pnpm 11.

```sh
pnpm install
pnpm lint && pnpm typecheck && pnpm test
pnpm build            # tsc to dist/out, then esbuild to dist/lambdas/<app>
pnpm local:up         # DynamoDB Local :8001, MinIO :9100 (S3 path-style, minioadmin/minioadmin), mock OIDC :8085
pnpm local:down
```

Local OIDC issuer: `http://localhost:8085/knapsack` (tokens carry `sub`, `client_id`, `token_use=access`).
