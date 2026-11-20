# modules/lambda

One knapsack Lambda (PLAN §12): IAM role with the `knapsack-boundary` permissions boundary, log group
`/aws/lambda/knapsack-<name>` (14 days), function (`nodejs22.x`, `arm64`, `index.handler`, X-Ray active,
`NODE_OPTIONS=--enable-source-maps`, `publish = true`) zipped from `dist/lambdas/<name>` with `archive_file`, and the
alias `live` pointing at the published version.

| Input | Meaning |
|---|---|
| `name` | App name; the function is `knapsack-<name>` |
| `source_dir` | `dist/lambdas/<name>` (run `pnpm build` first) |
| `env` | Environment variables (names from `libs/config`) |
| `memory`, `timeout` | MB, seconds |
| `policy_json` | Least-privilege inline policy; logs and X-Ray are added here |
| `permissions_boundary_arn` | `knapsack-boundary` from `infra/bootstrap` |

Outputs: `arn`, `alias_arn`, `invoke_arn` (alias), `role_name`, `role_arn`, `function_name`, `version`, `log_group_name`.
