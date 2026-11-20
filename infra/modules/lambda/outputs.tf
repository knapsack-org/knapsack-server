output "function_name" {
  value = aws_lambda_function.this.function_name
}

output "arn" {
  description = "Unqualified function ARN."
  value       = aws_lambda_function.this.arn
}

output "alias_arn" {
  description = "ARN of the `live` alias (qualified). Integrations and IAM grants use this."
  value       = aws_lambda_alias.live.arn
}

output "invoke_arn" {
  description = "Invoke ARN of the `live` alias, for API Gateway integrations and authorizers."
  value       = aws_lambda_alias.live.invoke_arn
}

output "version" {
  value = aws_lambda_function.this.version
}

output "role_name" {
  value = aws_iam_role.this.name
}

output "role_arn" {
  value = aws_iam_role.this.arn
}

output "log_group_name" {
  value = aws_cloudwatch_log_group.this.name
}
