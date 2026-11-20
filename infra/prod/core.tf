# Network, data stores and parameters (PLAN §4, §12): 2 public subnets without NAT, a security group without inbound
# rules, the `knapsack` table, the `knapsack-runs-<account>` bucket and the origin-verify secret.

data "aws_caller_identity" "current" {}
data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  account      = data.aws_caller_identity.current.account_id
  envs         = ["matlab", "python"]
  table_name   = "knapsack"
  bucket_name  = "knapsack-runs-${local.account}"
  boundary_arn = "arn:aws:iam::${local.account}:policy/knapsack-boundary"
  dist         = "${path.module}/${var.lambda_dist_dir}"
  issuer       = "https://cognito-idp.${var.region}.amazonaws.com/${aws_cognito_user_pool.main.id}"
}

# ---------------------------------------------------------------- network

resource "aws_vpc" "main" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "knapsack" }
}

resource "aws_internet_gateway" "main" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = "knapsack" }
}

resource "aws_subnet" "public" {
  count             = 2
  vpc_id            = aws_vpc.main.id
  cidr_block        = cidrsubnet(aws_vpc.main.cidr_block, 8, count.index)
  availability_zone = data.aws_availability_zones.available.names[count.index]
  # Worker VMs get a public IPv4 only while they run (Q7c); no NAT.
  map_public_ip_on_launch = true
  tags                    = { Name = "knapsack-public-${count.index}" }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.main.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.main.id
  }
  tags = { Name = "knapsack-public" }
}

resource "aws_route_table_association" "public" {
  count          = 2
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

# No inbound rule at all (Q7c): access goes through SSM. HTTPS out for ECR, S3, DynamoDB, Step Functions, SSM.
resource "aws_security_group" "worker" {
  name        = "knapsack-worker"
  description = "Worker VMs: no inbound, HTTPS out"
  vpc_id      = aws_vpc.main.id

  egress {
    description = "HTTPS to AWS APIs"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

# ---------------------------------------------------------------- DynamoDB + S3

resource "aws_dynamodb_table" "main" {
  name                        = local.table_name
  billing_mode                = "PAY_PER_REQUEST"
  hash_key                    = "PK"
  range_key                   = "SK"
  deletion_protection_enabled = true

  attribute {
    name = "PK"
    type = "S"
  }
  attribute {
    name = "SK"
    type = "S"
  }

  ttl {
    attribute_name = "expiresAt"
    enabled        = true
  }
}

resource "aws_s3_bucket" "runs" {
  bucket = local.bucket_name
}

resource "aws_s3_bucket_public_access_block" "runs" {
  bucket                  = aws_s3_bucket.runs.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "runs" {
  bucket = aws_s3_bucket.runs.id
  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "runs" {
  bucket = aws_s3_bucket.runs.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

data "aws_iam_policy_document" "tls_only" {
  statement {
    sid       = "DenyInsecureTransport"
    effect    = "Deny"
    actions   = ["s3:*"]
    resources = [aws_s3_bucket.runs.arn, "${aws_s3_bucket.runs.arn}/*"]
    principals {
      type        = "*"
      identifiers = ["*"]
    }
    condition {
      test     = "Bool"
      variable = "aws:SecureTransport"
      values   = ["false"]
    }
  }
}

resource "aws_s3_bucket_policy" "runs" {
  bucket     = aws_s3_bucket.runs.id
  policy     = data.aws_iam_policy_document.tls_only.json
  depends_on = [aws_s3_bucket_public_access_block.runs]
}

# Run results 180 days, cached instance sets 30 days (PLAN §12).
resource "aws_s3_bucket_lifecycle_configuration" "runs" {
  bucket = aws_s3_bucket.runs.id

  rule {
    id     = "expire-runs-180d"
    status = "Enabled"
    filter {
      prefix = "runs/"
    }
    expiration {
      days = 180
    }
  }

  rule {
    id     = "expire-instances-30d"
    status = "Enabled"
    filter {
      prefix = "instances/"
    }
    expiration {
      days = 30
    }
  }

  rule {
    id     = "abort-incomplete-uploads"
    status = "Enabled"
    filter {}
    abort_incomplete_multipart_upload {
      days_after_initiation = 1
    }
  }
}

# ---------------------------------------------------------------- origin lock (Q16, P5)

resource "random_password" "origin_verify" {
  length  = 48
  special = false
}

# CloudFront (infrastructure repo, edge branch) reads this value and sends it as x-origin-verify to both origins.
resource "aws_ssm_parameter" "origin_verify" {
  name        = "/knapsack/origin-verify"
  description = "x-origin-verify value CloudFront sends to the API and the stream Function URL"
  type        = "SecureString"
  value       = random_password.origin_verify.result
}
