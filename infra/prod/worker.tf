# Worker VMs (P2, Q6, Q7): ECS-optimised AL2023 arm64, one launch template per environment. The orchestrator's
# Ec2Launcher passes the job URI as tag `knapsack:job`; user-data reads it through IMDS (instance_metadata_tags),
# runs the same image as locally and powers off, which terminates the VM.

data "aws_ssm_parameter" "ecs_ami" {
  name = "/aws/service/ecs/optimized-ami/amazon-linux-2023/arm64/recommended/image_id"
}

locals {
  registry = "${local.account}.dkr.ecr.${var.region}.amazonaws.com"
  worker_image = { for env, img in var.worker_images : env => (
    img.digest != "" ? "${local.registry}/knapsack-worker-${env}@${img.digest}" : "${local.registry}/knapsack-worker-${env}:${img.tag}"
  ) }
}

data "aws_iam_policy_document" "worker_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["ec2.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "worker" {
  name                 = "knapsack-worker"
  assume_role_policy   = data.aws_iam_policy_document.worker_assume.json
  permissions_boundary = local.boundary_arn
}

data "aws_iam_policy_document" "worker" {
  statement {
    sid       = "EcrToken"
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }
  statement {
    sid       = "EcrPull"
    actions   = ["ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
    resources = [for env in local.envs : "arn:aws:ecr:${var.region}:${local.account}:repository/knapsack-worker-${env}"]
  }
  statement {
    sid       = "ReadInputs"
    actions   = ["s3:GetObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*", "${aws_s3_bucket.runs.arn}/instances/*"]
  }
  # A retried job (Spot interruption) lists the raw chunks its earlier attempt uploaded.
  statement {
    sid       = "ListRaw"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.runs.arn]
    condition {
      test     = "StringLike"
      variable = "s3:prefix"
      values   = ["runs/*"]
    }
  }
  statement {
    sid       = "WriteRaw"
    actions   = ["s3:PutObject"]
    resources = ["${aws_s3_bucket.runs.arn}/runs/*"]
  }
  statement {
    sid       = "Progress"
    actions   = ["dynamodb:GetItem", "dynamodb:UpdateItem"]
    resources = [aws_dynamodb_table.main.arn]
  }
  # Task tokens are not tied to a resource ARN.
  statement {
    sid       = "TaskTokens"
    actions   = ["states:SendTaskSuccess", "states:SendTaskFailure", "states:SendTaskHeartbeat"]
    resources = ["*"]
  }
  statement {
    sid       = "ContainerLogs"
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.worker.arn}:*"]
  }
}

resource "aws_iam_role_policy" "worker" {
  name   = "worker"
  role   = aws_iam_role.worker.id
  policy = data.aws_iam_policy_document.worker.json
}

# Session Manager access instead of inbound SSH (Q7c).
resource "aws_iam_role_policy_attachment" "worker_ssm" {
  role       = aws_iam_role.worker.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "worker" {
  name = "knapsack-worker"
  role = aws_iam_role.worker.name
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/knapsack/worker"
  retention_in_days = 14
}

resource "aws_launch_template" "worker" {
  for_each = toset(local.envs)

  name                                 = "knapsack-worker-${each.key}"
  description                          = "knapsack worker-${each.key} (P2)"
  image_id                             = data.aws_ssm_parameter.ecs_ami.insecure_value
  instance_type                        = var.worker_instance_type
  instance_initiated_shutdown_behavior = "terminate"
  update_default_version               = true
  vpc_security_group_ids               = [aws_security_group.worker.id]

  iam_instance_profile {
    arn = aws_iam_instance_profile.worker.arn
  }

  # IMDSv2 only (plan §17); hop limit 2 so the agent inside the container can watch the spot notice.
  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 2
    instance_metadata_tags      = "enabled"
  }

  block_device_mappings {
    device_name = "/dev/xvda"
    ebs {
      volume_size           = var.worker_root_gb
      volume_type           = "gp3"
      encrypted             = true
      delete_on_termination = true
    }
  }

  tag_specifications {
    resource_type = "instance"
    tags          = { Name = "knapsack-worker-${each.key}", Project = "knapsack", Component = "knapsack-server", "knapsack:env" = each.key }
  }

  tag_specifications {
    resource_type = "volume"
    tags          = { Name = "knapsack-worker-${each.key}", Project = "knapsack", Component = "knapsack-server" }
  }

  # The trap powers the VM off on every exit path, so a failed run never keeps a VM alive (the janitor is the backstop).
  user_data = base64encode(<<-EOT
    #!/bin/bash
    set -euo pipefail
    trap 'shutdown -h now' EXIT
    systemctl disable --now ecs || true
    IMDS=http://169.254.169.254/latest
    TOKEN=$(curl -sSf -X PUT "$IMDS/api/token" -H "X-aws-ec2-metadata-token-ttl-seconds: 600")
    meta() { curl -sSf -H "X-aws-ec2-metadata-token: $TOKEN" "$IMDS/meta-data/$1"; }
    JOB_URI=$(meta tags/instance/knapsack:job)
    INSTANCE_ID=$(meta instance-id)
    aws ecr get-login-password --region ${var.region} | docker login --username AWS --password-stdin ${local.registry}
    docker run --rm \
      --log-driver awslogs --log-opt awslogs-region=${var.region} \
      --log-opt awslogs-group=${aws_cloudwatch_log_group.worker.name} --log-opt awslogs-stream="$INSTANCE_ID-${each.key}" \
      -e JOB_URI="$JOB_URI" -e AWS_REGION=${var.region} \
      ${local.worker_image[each.key]}
  EOT
  )
}
