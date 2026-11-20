locals {
  account = var.account_id
  region  = var.region

  # Exact names of everything infra/prod creates (PLAN §12). The deploy role and the boundary are scoped to these,
  # never to a bare "knapsack-*" alone where a name is known, so neither can touch Knapview's or other projects' resources.
  apps = [
    "api", "api-stream", "instances", "output",
    "orchestrator-prepare", "orchestrator-start-worker", "orchestrator-finish", "orchestrator-fail",
    "orchestrator-cancel", "orchestrator-janitor", "orchestrator-cost-guard",
  ]
  function_names = [for a in local.apps : "knapsack-${a}"]
  worker_role    = "knapsack-worker"
  role_names     = concat(local.function_names, ["knapsack-run-sfn", local.worker_role])

  function_arns = flatten([for f in local.function_names : [
    "arn:aws:lambda:${local.region}:${local.account}:function:${f}",
    "arn:aws:lambda:${local.region}:${local.account}:function:${f}:*",
  ]])
  role_arns        = [for r in local.role_names : "arn:aws:iam::${local.account}:role/${r}"]
  worker_role_arn  = "arn:aws:iam::${local.account}:role/${local.worker_role}"
  instance_profile = "arn:aws:iam::${local.account}:instance-profile/${local.worker_role}"

  table_arn     = "arn:aws:dynamodb:${local.region}:${local.account}:table/knapsack"
  bucket_name   = "knapsack-runs-${local.account}"
  bucket_arns   = ["arn:aws:s3:::${local.bucket_name}", "arn:aws:s3:::${local.bucket_name}/*"]
  state_machine = "arn:aws:states:${local.region}:${local.account}:stateMachine:knapsack-run"
  executions    = "arn:aws:states:${local.region}:${local.account}:execution:knapsack-run:*"
  ecr_repos     = ["knapsack-worker-python", "knapsack-worker-matlab"]
  ecr_arns      = [for r in local.ecr_repos : "arn:aws:ecr:${local.region}:${local.account}:repository/${r}"]

  boundary_name = "knapsack-boundary"
  boundary_arn  = "arn:aws:iam::${local.account}:policy/${local.boundary_name}"

  ci_role_arns = [
    "arn:aws:iam::${local.account}:role/knapsack-server-plan",
    "arn:aws:iam::${local.account}:role/knapsack-server-deploy",
  ]
}
