output "plan_role_arn" {
  value = aws_iam_role.plan.arn
}

output "deploy_role_arn" {
  value = aws_iam_role.deploy.arn
}

output "permissions_boundary_arn" {
  value = aws_iam_policy.boundary.arn
}

output "ecr_repository_urls" {
  value = { for k, r in aws_ecr_repository.worker : k => r.repository_url }
}
