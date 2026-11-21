# GitHub OIDC roles for CI (PLAN §12, NB D8). The provider already exists, so it is looked up.
# Subjects use the immutable owner/repo ids, so renaming the org or repo can never widen trust.

data "aws_iam_openid_connect_provider" "github" {
  url = "https://token.actions.githubusercontent.com"
}

data "aws_iam_policy" "read_only" {
  name = "ReadOnlyAccess"
}

data "aws_iam_policy_document" "trust_plan" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${var.github_subject_prefix}:pull_request"]
    }
  }
}

data "aws_iam_policy_document" "trust_deploy" {
  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [data.aws_iam_openid_connect_provider.github.arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["${var.github_subject_prefix}:ref:refs/heads/main"]
    }
  }
}

# State access shared by both roles: read this project's state, and write/delete the S3-native lock files.
data "aws_iam_policy_document" "state" {
  statement {
    sid       = "ListProjectState"
    actions   = ["s3:ListBucket"]
    resources = ["arn:aws:s3:::${var.state_bucket}"]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["${var.state_prefix}/*"]
    }
  }

  statement {
    sid       = "ReadProjectState"
    actions   = ["s3:GetObject"]
    resources = ["arn:aws:s3:::${var.state_bucket}/${var.state_prefix}/*"]
  }

  statement {
    sid       = "LockFiles"
    actions   = ["s3:PutObject", "s3:DeleteObject"]
    resources = ["arn:aws:s3:::${var.state_bucket}/${var.state_prefix}/*.tflock"]
  }

  # ReadOnlyAccess includes s3:GetObject everywhere. Other projects' state files can hold secrets, so object reads
  # are denied outside this project's state prefix (terraform plan reads bucket configuration, never objects).
  statement {
    sid           = "NoObjectReadsElsewhere"
    effect        = "Deny"
    actions       = ["s3:GetObject", "s3:GetObjectVersion"]
    not_resources = ["arn:aws:s3:::${var.state_bucket}/${var.state_prefix}/*"]
  }

  statement {
    sid       = "NoSecretValues"
    effect    = "Deny"
    actions   = ["secretsmanager:GetSecretValue"]
    resources = ["*"]
  }
}

resource "aws_iam_policy" "state" {
  name        = "knapsack-server-state"
  description = "Terraform state access for the knapsack-server CI roles"
  policy      = data.aws_iam_policy_document.state.json
}

# ---------------------------------------------------------------- plan role (pull_request)

resource "aws_iam_role" "plan" {
  name                 = "knapsack-server-plan"
  description          = "Read-only terraform plan from pull requests of knapsack-org/knapsack-server"
  assume_role_policy   = data.aws_iam_policy_document.trust_plan.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "plan_read_only" {
  role       = aws_iam_role.plan.name
  policy_arn = data.aws_iam_policy.read_only.arn
}

resource "aws_iam_role_policy_attachment" "plan_state" {
  role       = aws_iam_role.plan.name
  policy_arn = aws_iam_policy.state.arn
}

# ---------------------------------------------------------------- deploy role (main)

resource "aws_iam_role" "deploy" {
  name                 = "knapsack-server-deploy"
  description          = "terraform apply, seed and smoke from main of knapsack-org/knapsack-server"
  assume_role_policy   = data.aws_iam_policy_document.trust_deploy.json
  max_session_duration = 3600
}

resource "aws_iam_role_policy_attachment" "deploy_read_only" {
  role       = aws_iam_role.deploy.name
  policy_arn = data.aws_iam_policy.read_only.arn
}

resource "aws_iam_role_policy_attachment" "deploy_state" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.state.arn
}

resource "aws_iam_policy" "deploy_iam" {
  name        = "knapsack-server-deploy-iam"
  description = "Deploy role: IAM, bounded by knapsack-boundary"
  policy      = data.aws_iam_policy_document.deploy_iam.json
}

resource "aws_iam_policy" "deploy_runtime" {
  name        = "knapsack-server-deploy-runtime"
  description = "Deploy role: the knapsack Lambdas and their log groups"
  policy      = data.aws_iam_policy_document.deploy_runtime.json
}

resource "aws_iam_role_policy_attachment" "deploy_runtime" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_runtime.arn
}

resource "aws_iam_policy" "deploy_services" {
  name        = "knapsack-server-deploy-services"
  description = "Deploy role: the knapsack-server resources, scoped by name"
  policy      = data.aws_iam_policy_document.deploy_services.json
}

resource "aws_iam_role_policy_attachment" "deploy_iam" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_iam.arn
}

resource "aws_iam_role_policy_attachment" "deploy_services" {
  role       = aws_iam_role.deploy.name
  policy_arn = aws_iam_policy.deploy_services.arn
}
