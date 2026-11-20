variable "name" {
  description = "App name, e.g. \"catalog-api\". The function is named knapsack-<name>."
  type        = string

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,40}$", var.name))
    error_message = "name must be lower-case kebab case."
  }
}

variable "source_dir" {
  description = "Directory holding the bundled index.js (+ map) for this app: dist/lambdas/<name> (scripts/bundle.mjs)."
  type        = string
}

variable "description" {
  type    = string
  default = ""
}

variable "env" {
  description = "Environment variables (names in libs/config/src). NODE_OPTIONS and POWERTOOLS_SERVICE_NAME are added."
  type        = map(string)
  default     = {}
}

variable "memory" {
  description = "Memory in MB."
  type        = number
  default     = 256
}

variable "timeout" {
  description = "Timeout in seconds."
  type        = number
  default     = 10
}

variable "policy_json" {
  description = "Least-privilege inline policy for the function's own resources (NB PLAN §8.5). Logs and X-Ray are added by the module."
  type        = string
}

variable "permissions_boundary_arn" {
  description = "ARN of the knapsack-boundary policy (infra/bootstrap). Every role in infra/prod sets it."
  type        = string
}

variable "log_retention_days" {
  type    = number
  default = 14
}
