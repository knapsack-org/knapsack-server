# Deploy permissions (PLAN §12, NB PLAN §8.6): scoped to the exact names infra/prod creates (locals.tf). Resources whose
# ARNs carry generated ids (HTTP API, Cognito, EC2 network) are scoped to their type or by the Project=knapsack tag.

data "aws_iam_policy_document" "deploy_iam" {
  statement {
    sid = "RolesOnlyWithBoundary"
    actions = [
      "iam:CreateRole",
      "iam:PutRolePolicy",
      "iam:DeleteRolePolicy",
      "iam:AttachRolePolicy",
      "iam:DetachRolePolicy",
      "iam:PutRolePermissionsBoundary",
    ]
    resources = local.role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PermissionsBoundary"
      values   = [local.boundary_arn]
    }
  }

  statement {
    sid = "ManageOwnRoles"
    actions = [
      "iam:DeleteRole",
      "iam:GetRole",
      "iam:GetRolePolicy",
      "iam:ListRolePolicies",
      "iam:ListAttachedRolePolicies",
      "iam:ListInstanceProfilesForRole",
      "iam:ListRoleTags",
      "iam:TagRole",
      "iam:UntagRole",
      "iam:UpdateRole",
      "iam:UpdateRoleDescription",
      "iam:UpdateAssumeRolePolicy",
    ]
    resources = local.role_arns
  }

  statement {
    sid       = "WorkerInstanceProfile"
    actions   = ["iam:CreateInstanceProfile", "iam:DeleteInstanceProfile", "iam:GetInstanceProfile", "iam:AddRoleToInstanceProfile", "iam:RemoveRoleFromInstanceProfile", "iam:TagInstanceProfile", "iam:UntagInstanceProfile"]
    resources = [local.instance_profile]
  }

  statement {
    sid       = "PassOwnRoles"
    actions   = ["iam:PassRole"]
    resources = local.role_arns
    condition {
      test     = "StringEquals"
      variable = "iam:PassedToService"
      values   = ["lambda.amazonaws.com", "states.amazonaws.com", "ec2.amazonaws.com"]
    }
  }

  statement {
    sid       = "NeverDropTheBoundary"
    effect    = "Deny"
    actions   = ["iam:DeleteRolePermissionsBoundary"]
    resources = ["*"]
  }

  statement {
    sid       = "NeverTouchCiIdentity"
    effect    = "Deny"
    actions   = ["iam:*"]
    resources = concat(local.ci_role_arns, [local.boundary_arn, "arn:aws:iam::${local.account}:policy/knapsack-server-*"])
  }
}

# Split from deploy_iam: one managed policy holds at most 6,144 characters, and the exact ARNs below need ≈ 4,000.
data "aws_iam_policy_document" "deploy_runtime" {
  statement {
    sid       = "Functions"
    actions   = ["lambda:*"]
    resources = local.function_arns
  }

  statement {
    sid     = "LogGroups"
    actions = ["logs:*"]
    resources = flatten([for g in concat(
      [for f in local.function_names : "/aws/lambda/${f}"],
      ["/aws/vendedlogs/states/knapsack-run", "/aws/apigateway/knapsack-api", "/knapsack/worker"],
      ) : [
      "arn:aws:logs:${local.region}:${local.account}:log-group:${g}",
      "arn:aws:logs:${local.region}:${local.account}:log-group:${g}:*",
    ]])
  }

  statement {
    sid = "LogDelivery"
    actions = [
      "logs:CreateLogDelivery",
      "logs:GetLogDelivery",
      "logs:UpdateLogDelivery",
      "logs:DeleteLogDelivery",
      "logs:ListLogDeliveries",
      "logs:PutResourcePolicy",
      "logs:DeleteResourcePolicy",
      "logs:DescribeResourcePolicies",
      "logs:DescribeLogGroups",
    ]
    resources = ["*"]
  }
}

data "aws_iam_policy_document" "deploy_services" {
  statement {
    sid       = "WriteProdState"
    actions   = ["s3:PutObject"]
    resources = ["arn:aws:s3:::${var.state_bucket}/${var.state_prefix}/prod.tfstate"]
  }

  # images.yml pushes the arm64 worker images on main (plan 2).
  statement {
    sid       = "PushWorkerImages"
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:PutImage", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = local.ecr_arns
  }

  statement {
    sid       = "EcrToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    sid       = "Table"
    actions   = ["dynamodb:*"]
    resources = [local.table_arn, "${local.table_arn}/*"]
  }

  statement {
    sid       = "Bucket"
    actions   = ["s3:*"]
    resources = local.bucket_arns
  }

  statement {
    sid       = "HttpApi"
    actions   = ["apigateway:*"]
    resources = ["arn:aws:apigateway:${local.region}::/apis", "arn:aws:apigateway:${local.region}::/apis/*", "arn:aws:apigateway:${local.region}::/tags/*"]
  }

  statement {
    sid     = "RunPipeline"
    actions = ["states:*", "sns:*", "events:*"]
    resources = [
      local.state_machine,
      "${local.state_machine}:*",
      local.executions,
      "arn:aws:sns:${local.region}:${local.account}:knapsack-alerts",
      "arn:aws:sns:${local.region}:${local.account}:knapsack-cost-kill",
      "arn:aws:events:${local.region}:${local.account}:rule/knapsack-janitor",
    ]
  }

  statement {
    sid       = "Alarms"
    actions   = ["cloudwatch:*"]
    resources = ["arn:aws:cloudwatch:${local.region}:${local.account}:alarm:knapsack-*"]
  }

  statement {
    sid       = "Budget"
    actions   = ["budgets:*"]
    resources = ["arn:aws:budgets::${local.account}:budget/knapsack-monthly"]
  }

  statement {
    sid       = "Parameters"
    actions   = ["ssm:PutParameter", "ssm:DeleteParameter", "ssm:GetParameter", "ssm:GetParameters", "ssm:AddTagsToResource", "ssm:RemoveTagsFromResource", "ssm:ListTagsForResource"]
    resources = ["arn:aws:ssm:${local.region}:${local.account}:parameter/knapsack/*"]
  }

  # User pool ARNs carry a generated id.
  statement {
    sid       = "Cognito"
    actions   = ["cognito-idp:*"]
    resources = ["arn:aws:cognito-idp:${local.region}:${local.account}:userpool/*"]
  }

  statement {
    sid       = "CognitoCreate"
    actions   = ["cognito-idp:CreateUserPool", "cognito-idp:DescribeUserPoolDomain", "cognito-idp:CreateUserPoolDomain", "cognito-idp:DeleteUserPoolDomain"]
    resources = ["*"]
  }

  # Network and launch templates: created only with Project=knapsack, changed only when already tagged so.
  statement {
    sid       = "NetworkCreate"
    actions   = ["ec2:CreateVpc", "ec2:CreateSubnet", "ec2:CreateInternetGateway", "ec2:CreateRouteTable", "ec2:CreateSecurityGroup", "ec2:CreateLaunchTemplate"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:RequestTag/Project"
      values   = ["knapsack"]
    }
  }

  statement {
    sid       = "NetworkTagOnCreate"
    actions   = ["ec2:CreateTags"]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "ec2:CreateAction"
      values   = ["CreateVpc", "CreateSubnet", "CreateInternetGateway", "CreateRouteTable", "CreateSecurityGroup", "CreateLaunchTemplate"]
    }
  }

  statement {
    sid = "NetworkManage"
    actions = [
      "ec2:DeleteVpc", "ec2:ModifyVpcAttribute", "ec2:DeleteSubnet", "ec2:ModifySubnetAttribute",
      "ec2:AttachInternetGateway", "ec2:DetachInternetGateway", "ec2:DeleteInternetGateway",
      "ec2:CreateRoute", "ec2:DeleteRoute", "ec2:AssociateRouteTable", "ec2:DisassociateRouteTable", "ec2:DeleteRouteTable",
      "ec2:AuthorizeSecurityGroupEgress", "ec2:RevokeSecurityGroupEgress", "ec2:DeleteSecurityGroup",
      "ec2:CreateLaunchTemplateVersion", "ec2:ModifyLaunchTemplate", "ec2:DeleteLaunchTemplate",
      "ec2:CreateTags", "ec2:DeleteTags",
    ]
    resources = ["*"]
    condition {
      test     = "StringEquals"
      variable = "aws:ResourceTag/Project"
      values   = ["knapsack"]
    }
  }
}
