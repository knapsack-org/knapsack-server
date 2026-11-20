variable "account_id" {
  type    = string
  default = "764763463144"
}

variable "region" {
  description = "Region of the knapsack-server resources (Q14)."
  type        = string
  default     = "eu-west-3"
}

variable "state_bucket" {
  type    = string
  default = "portfolio-tfstate-764763463144"
}

variable "state_prefix" {
  description = "Key prefix of this project's state files in the shared bucket."
  type        = string
  default     = "projects/knapsack-server"
}

variable "github_subject_prefix" {
  description = "Immutable OIDC subject prefix (NB D8, as for Knapview): repo:<owner>@<owner_id>/<repo>@<repo_id>."
  type        = string
  default     = "repo:knapsack-org@357448643/knapsack-server@1465413985"
}
