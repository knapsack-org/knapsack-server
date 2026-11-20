terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.7"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.7"
    }
  }

  backend "s3" {
    bucket       = "portfolio-tfstate-764763463144"
    key          = "projects/knapsack-server/prod.tfstate"
    region       = "eu-west-3"
    use_lockfile = true
    encrypt      = true
  }
}

provider "aws" {
  region              = var.region
  allowed_account_ids = [var.account_id]

  default_tags {
    tags = {
      Project   = "knapsack"
      Component = "knapsack-server"
      ManagedBy = "terraform"
    }
  }
}

variable "region" {
  type    = string
  default = "eu-west-3"
}

variable "account_id" {
  type    = string
  default = "764763463144"
}

# Sensitive: never print it in plan output; lives in the git-ignored terraform.tfvars (plan §16).
variable "alert_email" {
  description = "Receives alarms, budget alerts and janitor notices. The SNS subscription must be confirmed once."
  type        = string
  sensitive   = true
}

variable "lambda_dist_dir" {
  description = "Bundles from scripts/bundle.mjs, relative to this directory. Run `pnpm build` before plan."
  type        = string
  default     = "../../dist/lambdas"
}

variable "app_version" {
  description = "server_version in run files and GET /api/v1/health (CI passes the commit SHA)."
  type        = string
  default     = "0.0.0"
}

variable "site_host" {
  description = "Public host of Knapview and the API (Q12, Q13)."
  type        = string
  default     = "knapsack.rafikadiche.com"
}

variable "cognito_domain_prefix" {
  type    = string
  default = "knapsack-rafikadiche"
}

variable "worker_instance_type" {
  description = "Worker VM type (Q21). c7g.4xlarge is the faster option with the same cost per run (plan §15)."
  type        = string
  default     = "c7g.xlarge"
}

variable "worker_root_gb" {
  description = "Root volume of a worker VM; the ECS-optimised AMI needs at least 30 GB (plan §17)."
  type        = number
  default     = 30
}

variable "worker_images" {
  description = "Worker image per environment: ECR tag and digest (plan 2 fills these from images.yml)."
  type = map(object({
    tag           = string
    digest        = string
    benchmark_sha = string
  }))
  default = {
    matlab = { tag = "unset", digest = "", benchmark_sha = "" }
    python = { tag = "unset", digest = "", benchmark_sha = "" }
  }
}

variable "max_vm_age_minutes" {
  description = "The janitor terminates worker VMs older than this (P3)."
  type        = number
  default     = 45
}

variable "budget_usd" {
  description = "Monthly AWS Budget with the kill switch (Q10)."
  type        = number
  default     = 3.5
}
