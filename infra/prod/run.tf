# State machine knapsack-run (PLAN §7, Q19): Standard, JSONata, waits for the worker-agent's task token.

data "aws_iam_policy_document" "sfn_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["states.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
  }
}

resource "aws_iam_role" "sfn" {
  name                 = "knapsack-run-sfn"
  assume_role_policy   = data.aws_iam_policy_document.sfn_assume.json
  permissions_boundary = local.boundary_arn
}

locals {
  sfn_steps = ["orchestrator-prepare", "instances", "orchestrator-start-worker", "output", "orchestrator-finish", "orchestrator-fail"]
}

data "aws_iam_policy_document" "sfn" {
  statement {
    sid       = "InvokeSteps"
    actions   = ["lambda:InvokeFunction"]
    resources = [for s in local.sfn_steps : module.fn[s].alias_arn]
  }
  statement {
    sid       = "LogDelivery"
    actions   = ["logs:CreateLogDelivery", "logs:GetLogDelivery", "logs:UpdateLogDelivery", "logs:DeleteLogDelivery", "logs:ListLogDeliveries", "logs:PutResourcePolicy", "logs:DescribeResourcePolicies", "logs:DescribeLogGroups"]
    resources = ["*"]
  }
  statement {
    sid       = "XRay"
    actions   = ["xray:PutTraceSegments", "xray:PutTelemetryRecords", "xray:GetSamplingRules", "xray:GetSamplingTargets"]
    resources = ["*"]
  }
}

resource "aws_iam_role_policy" "sfn" {
  name   = "run"
  role   = aws_iam_role.sfn.id
  policy = data.aws_iam_policy_document.sfn.json
}

resource "aws_cloudwatch_log_group" "sfn" {
  name              = "/aws/vendedlogs/states/knapsack-run"
  retention_in_days = 14
}

resource "aws_sfn_state_machine" "run" {
  name     = "knapsack-run"
  type     = "STANDARD"
  role_arn = aws_iam_role.sfn.arn
  definition = templatefile("${path.module}/run.asl.json", {
    prepare      = module.fn["orchestrator-prepare"].alias_arn
    instances    = module.fn["instances"].alias_arn
    start_worker = module.fn["orchestrator-start-worker"].alias_arn
    output       = module.fn["output"].alias_arn
    finish       = module.fn["orchestrator-finish"].alias_arn
    fail         = module.fn["orchestrator-fail"].alias_arn
  })

  logging_configuration {
    log_destination        = "${aws_cloudwatch_log_group.sfn.arn}:*"
    include_execution_data = false
    level                  = "ERROR"
  }

  tracing_configuration {
    enabled = true
  }

  depends_on = [aws_iam_role_policy.sfn]
}
