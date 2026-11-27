# The 11 Lambdas of scripts/bundle.mjs (PLAN §3, §6) with least-privilege policies composed from the blocks below.
# Env names follow Lane B's libs/config (reports/lane-b.md). The state machine ARN is built from its name, because
# the state machine itself references these functions.

locals {
  state_machine_arn = "arn:aws:states:${var.region}:${local.account}:stateMachine:knapsack-run"
  common_env = {
    TABLE_NAME        = local.table_name
    BUCKET_NAME       = local.bucket_name
    LOG_LEVEL         = "INFO"
    SERVER_VERSION    = var.app_version
    STATE_MACHINE_ARN = local.state_machine_arn
  }
  orchestrator_env = merge(local.common_env, {
    LAUNCH_TEMPLATE_MATLAB = aws_launch_template.worker["matlab"].name
    LAUNCH_TEMPLATE_PYTHON = aws_launch_template.worker["python"].name
    SUBNET_IDS             = join(",", aws_subnet.public[*].id)
    MAX_VM_AGE_MINUTES     = tostring(var.max_vm_age_minutes)
    ALERT_TOPIC_ARN        = aws_sns_topic.alerts.arn
  })
  output_env = merge(local.common_env, {
    BENCHMARK_SHA_MATLAB = var.worker_images["matlab"].benchmark_sha
    BENCHMARK_SHA_PYTHON = var.worker_images["python"].benchmark_sha
    IMAGE_DIGEST_MATLAB  = var.worker_images["matlab"].digest
    IMAGE_DIGEST_PYTHON  = var.worker_images["python"].digest
  })
  api_env = merge(local.orchestrator_env, {
    OIDC_ISSUER         = local.issuer
    OIDC_CLIENT_ID      = aws_cognito_user_pool_client.knapview.id
    ORIGIN_VERIFY_PARAM = aws_ssm_parameter.origin_verify.name
    CATALOG_DIR         = "/var/task/catalog"
  })

  # app => [policy blocks, memory MB, timeout s, env]
  functions = {
    "api"                       = { policies = ["table", "runs_read", "runs_upload", "runs_delete", "sfn", "vm_stop", "origin"], memory = 512, timeout = 15, env = local.api_env }
    "api-stream"                = { policies = ["table_read", "origin"], memory = 256, timeout = 900, env = merge(local.common_env, { ORIGIN_VERIFY_PARAM = aws_ssm_parameter.origin_verify.name, OIDC_ISSUER = local.issuer, OIDC_CLIENT_ID = aws_cognito_user_pool_client.knapview.id }) }
    "instances"                 = { policies = ["table", "runs_rw"], memory = 512, timeout = 60, env = local.common_env }
    "output"                    = { policies = ["table", "runs_rw"], memory = 1024, timeout = 120, env = local.output_env }
    "orchestrator-prepare"      = { policies = ["table"], memory = 256, timeout = 30, env = local.orchestrator_env }
    "orchestrator-start-worker" = { policies = ["table", "runs_rw", "vm_start"], memory = 256, timeout = 60, env = local.orchestrator_env }
    "orchestrator-finish"       = { policies = ["table", "sfn"], memory = 256, timeout = 30, env = local.orchestrator_env }
    "orchestrator-fail"         = { policies = ["table", "sfn", "vm_stop"], memory = 256, timeout = 30, env = local.orchestrator_env }
    "orchestrator-cancel"       = { policies = ["table", "sfn", "vm_stop"], memory = 256, timeout = 30, env = local.orchestrator_env }
    "orchestrator-janitor"      = { policies = ["table", "vm_stop", "alerts"], memory = 256, timeout = 60, env = local.orchestrator_env }
    "orchestrator-cost-guard"   = { policies = ["table", "sfn", "vm_stop"], memory = 256, timeout = 60, env = local.orchestrator_env }
  }
}

data "aws_iam_policy_document" "block_table" {
  statement {
    sid       = "Table"
    actions   = ["dynamodb:GetItem", "dynamodb:Query", "dynamodb:PutItem", "dynamodb:UpdateItem", "dynamodb:DeleteItem", "dynamodb:ConditionCheckItem", "dynamodb:TransactWriteItems"]
    resources = [aws_dynamodb_table.main.arn]
  }
}

data "aws_iam_policy_document" "block_table_read" {
  statement {
    sid       = "TableRead"
    actions   = ["dynamodb:GetItem"]
    resources = [aws_dynamodb_table.main.arn]
  }
}

data "aws_iam_policy_document" "block_runs_read" {
  statement {
    sid       = "RunsRead"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*"]
  }
}

# Uploaded run files (ADR 0022): the API writes runs/<id>/<env>.json.gz.
data "aws_iam_policy_document" "block_runs_upload" {
  statement {
    sid       = "RunsUpload"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*"]
  }
}

# DELETE /runs/{id} (ADR 0027): list runs/<id>/ and delete its objects; nothing outside runs/.
data "aws_iam_policy_document" "block_runs_delete" {
  statement {
    sid       = "RunsDelete"
    actions   = ["s3:DeleteObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*"]
  }
  statement {
    sid       = "RunsListPrefix"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.runs.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["runs/*"]
    }
  }
}

data "aws_iam_policy_document" "block_runs_rw" {
  statement {
    sid       = "RunsObjects"
    actions   = ["s3:GetObject", "s3:PutObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*", "${aws_s3_bucket.runs.arn}/instances/*"]
  }
  statement {
    sid       = "RunsList"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.runs.arn]
  }
}

data "aws_iam_policy_document" "block_sfn" {
  statement {
    sid       = "StartRuns"
    actions   = ["states:StartExecution", "states:ListExecutions"]
    resources = [local.state_machine_arn]
  }
  statement {
    sid       = "StopRuns"
    actions   = ["states:StopExecution", "states:DescribeExecution"]
    resources = ["arn:aws:states:${var.region}:${local.account}:execution:knapsack-run:*"]
  }
}

data "aws_iam_policy_document" "block_vm_stop" {
  statement {
    sid       = "DescribeVms"
    actions   = ["ec2:DescribeInstances"]
    resources = ["*"]
  }
  statement {
    sid       = "TerminateOwnVms"
    actions   = ["ec2:TerminateInstances"]
    resources = ["arn:aws:ec2:${var.region}:${local.account}:instance/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["knapsack"]
    }
  }
}

data "aws_iam_policy_document" "block_vm_start" {
  statement {
    sid       = "RunTaggedVms"
    actions   = ["ec2:RunInstances"]
    resources = ["arn:aws:ec2:${var.region}:${local.account}:instance/*", "arn:aws:ec2:${var.region}:${local.account}:volume/*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["knapsack"]
    }
  }
  statement {
    sid     = "RunFromOwnTemplates"
    actions = ["ec2:RunInstances"]
    resources = concat(
      [for lt in aws_launch_template.worker : lt.arn],
      aws_subnet.public[*].arn,
      [aws_security_group.worker.arn, "arn:aws:ec2:${var.region}::image/*"],
      # Created by the launch without tags (the launcher tags only instance and volume): scoped by template, subnet, group.
      ["arn:aws:ec2:${var.region}:${local.account}:network-interface/*", "arn:aws:ec2:${var.region}:${local.account}:spot-instances-request/*"],
    )
  }
  statement {
    sid       = "TagOnLaunch"
    actions   = ["ec2:CreateTags"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["RunInstances"]
    }
  }
  statement {
    sid       = "PassWorkerRole"
    actions   = ["iam:PassRole"]
    resources = [aws_iam_role.worker.arn]
  }
  # First Spot request of the account creates the EC2 Spot service-linked role.
  statement {
    sid       = "SpotServiceLinkedRole"
    actions   = ["iam:CreateServiceLinkedRole"]
    resources = ["arn:aws:iam::${local.account}:role/aws-service-role/spot.amazonaws.com/*"]
    condition {
      test     = "StringEquals"
      variable = "iam:AWSServiceName"
      values   = ["spot.amazonaws.com"]
    }
  }
}

data "aws_iam_policy_document" "block_origin" {
  statement {
    sid       = "OriginVerify"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.origin_verify.arn]
  }
}

data "aws_iam_policy_document" "block_alerts" {
  statement {
    sid       = "Alerts"
    actions   = ["sns:Publish"]
    resources = [aws_sns_topic.alerts.arn]
  }
}

locals {
  policy_blocks = {
    table       = data.aws_iam_policy_document.block_table.json
    table_read  = data.aws_iam_policy_document.block_table_read.json
    runs_read   = data.aws_iam_policy_document.block_runs_read.json
    runs_rw     = data.aws_iam_policy_document.block_runs_rw.json
    runs_upload = data.aws_iam_policy_document.block_runs_upload.json
    runs_delete = data.aws_iam_policy_document.block_runs_delete.json
    sfn         = data.aws_iam_policy_document.block_sfn.json
    vm_stop     = data.aws_iam_policy_document.block_vm_stop.json
    vm_start    = data.aws_iam_policy_document.block_vm_start.json
    origin      = data.aws_iam_policy_document.block_origin.json
    alerts      = data.aws_iam_policy_document.block_alerts.json
  }
}

data "aws_iam_policy_document" "fn" {
  for_each                = local.functions
  source_policy_documents = [for p in each.value.policies : local.policy_blocks[p]]
}

module "fn" {
  source   = "../modules/lambda"
  for_each = local.functions

  name                     = each.key
  source_dir               = "${local.dist}/${each.key}"
  memory                   = each.value.memory
  timeout                  = each.value.timeout
  env                      = each.value.env
  policy_json              = data.aws_iam_policy_document.fn[each.key].json
  permissions_boundary_arn = local.boundary_arn
}
