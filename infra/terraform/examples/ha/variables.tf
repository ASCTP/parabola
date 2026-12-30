variable "aws_region" {
  description = "AWS region for the example deployment."
  type        = string
  default     = "us-east-1"
}

variable "name" {
  description = "Prefix for the example VPC and subnet names."
  type        = string
  default     = "parabola"
}

variable "vpc_cidr" {
  description = "CIDR block for the example VPC."
  type        = string
  default     = "10.30.0.0/16"
}

variable "availability_zones" {
  description = "Availability zones used by the high availability example."
  type        = list(string)
  default     = ["us-east-1a", "us-east-1b", "us-east-1c"]
}

variable "certificate_arn" {
  description = "ARN of an ACM certificate covering the load balancer DNS names."
  type        = string
}

variable "container_image" {
  description = "Parabola container image."
  type        = string
  default     = "ghcr.io/asctp/parabola:latest"
}

variable "network" {
  description = "Parabola network: testnet or mainnet."
  type        = string
  default     = "testnet"
}

variable "arc_start_block" {
  description = "Arc block the indexer worker starts from."
  type        = number
  default     = 1
}

variable "stellar_start_ledger" {
  description = "Stellar ledger the indexer worker starts from."
  type        = number
  default     = 1
}

variable "api_token_secret_name" {
  description = "Secrets Manager secret name for the API bearer token."
  type        = string
  default     = "parabola/api-token"
}

variable "store_token_secret_name" {
  description = "Secrets Manager secret name for the store bearer token."
  type        = string
  default     = "parabola/store-token"
}

variable "database_url_secret_name" {
  description = "Secrets Manager secret name for the PostgreSQL DATABASE_URL."
  type        = string
  default     = "parabola/database-url"
}

variable "operator_cidr_blocks" {
  description = "CIDR blocks allowed to reach the internal store load balancer, for example a VPN or bastion range."
  type        = list(string)
  default     = []
}
