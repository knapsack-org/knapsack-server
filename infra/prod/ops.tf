# Auth (PLAN §9), cost guard (Q8, Q10) and monitoring within budget (P3): Cognito Lite with admin-created users,
# a $3.50 budget whose 100 % ACTUAL alert triggers cost-guard, 4 alarms on AWS metrics, the janitor every 15 min.

# ---------------------------------------------------------------- Cognito

resource "aws_cognito_user_pool" "main" {
  name                = "knapsack"
  user_pool_tier      = "LITE"
  deletion_protection = "ACTIVE"
  username_attributes = ["email"]

  admin_create_user_config {
    allow_admin_create_user_only = true
  }

  password_policy {
    minimum_length    = 12
    require_lowercase = true
    require_uppercase = true
    require_numbers   = true
    require_symbols   = false
  }

  account_recovery_setting {
    recovery_mechanism {
      name     = "verified_email"
      priority = 1
    }
  }
}

# Account types (ADR 0028): the API reads them from `cognito:groups` in the access token; a lower precedence wins.
# Members are added with `aws cognito-idp admin-add-user-to-group` (emails stay out of the repo).
resource "aws_cognito_user_group" "account" {
  for_each     = { administrator = 1, premium = 2, pro = 3 }
  name         = each.key
  precedence   = each.value
  user_pool_id = aws_cognito_user_pool.main.id
  description  = "Knapview ${each.key} account (ADR 0028)"
}

resource "aws_cognito_user_pool_domain" "main" {
  domain       = var.cognito_domain_prefix
  user_pool_id = aws_cognito_user_pool.main.id
}

# Public client (no secret), authorization code + PKCE for oidc-client-ts in Knapview, and SRP for the sign-in
# form on the Knapview landing page (the password never leaves the browser).
resource "aws_cognito_user_pool_client" "knapview" {
  name                                 = "knapview"
  user_pool_id                         = aws_cognito_user_pool.main.id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = ["https://${var.site_host}/simulation/run/", "https://${var.site_host}/dataset/run/"] # /dataset/run/: sign-ins begun before the 2026-12-03 rename
  logout_urls                          = ["https://${var.site_host}/"]
  explicit_auth_flows                  = ["ALLOW_REFRESH_TOKEN_AUTH", "ALLOW_USER_SRP_AUTH"]
  prevent_user_existence_errors        = "ENABLED"
  enable_token_revocation              = true
  access_token_validity                = 60
  id_token_validity                    = 60
  refresh_token_validity               = 30 # "remember me" on the Knapview sign-in form (ADR 0021)
  token_validity_units {
    access_token  = "minutes"
    id_token      = "minutes"
    refresh_token = "days"
  }
}

# ---------------------------------------------------------------- alerts + cost guard

resource "aws_sns_topic" "alerts" {
  name = "knapsack-alerts"
}

resource "aws_sns_topic_subscription" "alerts_email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

resource "aws_sns_topic" "cost_kill" {
  name = "knapsack-cost-kill"
}

data "aws_iam_policy_document" "cost_kill" {
  statement {
    sid     = "OwnerManages"
    actions = ["SNS:GetTopicAttributes", "SNS:SetTopicAttributes", "SNS:Subscribe", "SNS:ListSubscriptionsByTopic"]
    principals {
      type        = "AWS"
      identifiers = ["arn:aws:iam::${local.account}:root"]
    }
    resources = [aws_sns_topic.cost_kill.arn]
  }
  statement {
    sid     = "BudgetsPublish"
    actions = ["SNS:Publish"]
    principals {
      type        = "Service"
      identifiers = ["budgets.amazonaws.com"]
    }
    resources = [aws_sns_topic.cost_kill.arn]
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [local.account]
    }
  }
}

resource "aws_sns_topic_policy" "cost_kill" {
  arn    = aws_sns_topic.cost_kill.arn
  policy = data.aws_iam_policy_document.cost_kill.json
}

resource "aws_sns_topic_subscription" "cost_guard" {
  topic_arn = aws_sns_topic.cost_kill.arn
  protocol  = "lambda"
  endpoint  = module.fn["orchestrator-cost-guard"].alias_arn
}

resource "aws_lambda_permission" "cost_guard" {
  statement_id  = "AllowCostKillTopic"
  action        = "lambda:InvokeFunction"
  function_name = module.fn["orchestrator-cost-guard"].function_name
  qualifier     = "live"
  principal     = "sns.amazonaws.com"
  source_arn    = aws_sns_topic.cost_kill.arn
}

# Filtered on Project=knapsack (cost-allocation tag): includes Knapview's site resources if they carry that tag.
resource "aws_budgets_budget" "monthly" {
  name         = "knapsack-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  cost_filter {
    name   = "TagKeyValue"
    values = ["user:Project$knapsack"]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
    subscriber_sns_topic_arns  = [aws_sns_topic.cost_kill.arn]
  }

  depends_on = [aws_sns_topic_policy.cost_kill]
}

# ---------------------------------------------------------------- janitor (P3)

resource "aws_cloudwatch_event_rule" "janitor" {
  name                = "knapsack-janitor"
  description         = "Terminate knapsack worker VMs older than max_vm_age_minutes"
  schedule_expression = "rate(15 minutes)"
}

resource "aws_cloudwatch_event_target" "janitor" {
  rule = aws_cloudwatch_event_rule.janitor.name
  arn  = module.fn["orchestrator-janitor"].alias_arn
}

resource "aws_lambda_permission" "janitor" {
  statement_id  = "AllowJanitorSchedule"
  action        = "lambda:InvokeFunction"
  function_name = module.fn["orchestrator-janitor"].function_name
  qualifier     = "live"
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.janitor.arn
}

# ---------------------------------------------------------------- 4 alarms, AWS metrics only (P3)

locals {
  alarms = {
    "knapsack-run-failed" = {
      description = "A knapsack-run execution failed (PLAN §7)."
      namespace   = "AWS/States", metric = "ExecutionsFailed", dimensions = { StateMachineArn = aws_sfn_state_machine.run.arn }
    }
    "knapsack-api-5xx" = {
      description = "The API returned 5xx."
      namespace   = "AWS/ApiGateway", metric = "5xx", dimensions = { ApiId = aws_apigatewayv2_api.http.id }
    }
    "knapsack-cost-guard-errors" = {
      description = "The cost-guard Lambda failed: the kill switch may not have run."
      namespace   = "AWS/Lambda", metric = "Errors", dimensions = { FunctionName = module.fn["orchestrator-cost-guard"].function_name }
    }
    "knapsack-janitor-errors" = {
      description = "The janitor Lambda failed: old worker VMs may still run."
      namespace   = "AWS/Lambda", metric = "Errors", dimensions = { FunctionName = module.fn["orchestrator-janitor"].function_name }
    }
  }
}

resource "aws_cloudwatch_metric_alarm" "this" {
  for_each            = local.alarms
  alarm_name          = each.key
  alarm_description   = each.value.description
  namespace           = each.value.namespace
  metric_name         = each.value.metric
  dimensions          = each.value.dimensions
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  treat_missing_data  = "notBreaching"
  alarm_actions       = [aws_sns_topic.alerts.arn]
}

# ---------------------------------------------------------------- outputs

output "api_endpoint" {
  value = aws_apigatewayv2_api.http.api_endpoint
}

output "stream_function_url" {
  value = aws_lambda_function_url.stream.function_url
}

output "oidc_issuer" {
  value = local.issuer
}

output "cognito_client_id" {
  value = aws_cognito_user_pool_client.knapview.id
}

output "cognito_domain" {
  value = "https://${aws_cognito_user_pool_domain.main.domain}.auth.${var.region}.amazoncognito.com"
}

output "origin_verify_parameter" {
  value = aws_ssm_parameter.origin_verify.name
}

output "bucket" {
  value = aws_s3_bucket.runs.bucket
}
