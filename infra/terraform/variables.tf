variable "name" {
  description = "Prefix for all resource names created by the module."
  type        = string
  default     = "parabola"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,24}$", var.name))
    error_message = "name must start with a lowercase letter, contain only lowercase letters, digits and hyphens, and be between 2 and 25 characters."
  }
}

variable "vpc_id" {
  description = "ID of the existing VPC that hosts the deployment."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnet IDs in at least two availability zones for the services, database and internal store load balancer."
  type        = list(string)

  validation {
    condition     = length(var.private_subnet_ids) >= 2
    error_message = "At least two private subnets in different availability zones are required."
  }
}

variable "public_subnet_ids" {
  description = "Public subnet IDs in at least two availability zones for the internet-facing API load balancer and NAT gateways."
  type        = list(string)

  validation {
    condition     = length(var.public_subnet_ids) >= 2
    error_message = "At least two public subnets in different availability zones are required."
  }
}

variable "certificate_arn" {
  description = "ARN of the ACM certificate used by the API and internal store HTTPS listeners."
  type        = string
}

variable "container_image" {
  description = "Parabola container image for the store, API and indexer worker roles."
  type        = string
  default     = "ghcr.io/asctp/parabola:latest"
}

variable "network" {
  description = "Parabola network the indexer worker reads: testnet or mainnet."
  type        = string
  default     = "testnet"

  validation {
    condition     = contains(["testnet", "mainnet"], var.network)
    error_message = "network must be either testnet or mainnet."
  }
}

variable "arc_start_block" {
  description = "Arc block the indexer worker starts from. Only applies to a new store."
  type        = number
  default     = 1

  validation {
    condition     = var.arc_start_block >= 0
    error_message = "arc_start_block must be zero or greater."
  }
}

variable "stellar_start_ledger" {
  description = "Stellar ledger the indexer worker starts from. Only applies to a new store."
  type        = number
  default     = 1

  validation {
    condition     = var.stellar_start_ledger >= 0
    error_message = "stellar_start_ledger must be zero or greater."
  }
}

variable "api_token_secret_name" {
  description = "Name of the Secrets Manager secret holding the API bearer token. The value is injected by ECS and never passed through variables or outputs."
  type        = string
}

variable "store_token_secret_name" {
  description = "Name of the Secrets Manager secret holding the store server bearer token."
  type        = string
}

variable "database_url_secret_name" {
  description = "Name of the Secrets Manager secret holding the PostgreSQL DATABASE_URL used by the services."
  type        = string
}

variable "additional_secret_names" {
  description = "Optional map of environment variable name to Secrets Manager secret name injected into every task."
  type        = map(string)
  default     = {}
}

variable "api_desired_count" {
  description = "Desired number of API ECS tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.api_desired_count >= 0
    error_message = "api_desired_count must be zero or greater."
  }
}

variable "store_desired_count" {
  description = "Desired number of store server ECS tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.store_desired_count >= 0
    error_message = "store_desired_count must be zero or greater."
  }
}

variable "worker_desired_count" {
  description = "Desired number of indexer worker ECS tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.worker_desired_count >= 0
    error_message = "worker_desired_count must be zero or greater."
  }
}

variable "api_cpu" {
  description = "Fargate CPU units for each API task."
  type        = number
  default     = 256
}

variable "api_memory" {
  description = "Fargate memory in MiB for each API task."
  type        = number
  default     = 512
}

variable "store_cpu" {
  description = "Fargate CPU units for each store task."
  type        = number
  default     = 256
}

variable "store_memory" {
  description = "Fargate memory in MiB for each store task."
  type        = number
  default     = 512
}

variable "worker_cpu" {
  description = "Fargate CPU units for each indexer worker task."
  type        = number
  default     = 512
}

variable "worker_memory" {
  description = "Fargate memory in MiB for each indexer worker task."
  type        = number
  default     = 1024
}

variable "cpu_architecture" {
  description = "Fargate task CPU architecture: X86_64 or ARM64."
  type        = string
  default     = "X86_64"

  validation {
    condition     = contains(["X86_64", "ARM64"], var.cpu_architecture)
    error_message = "cpu_architecture must be X86_64 or ARM64."
  }
}

variable "db_instance_class" {
  description = "RDS PostgreSQL instance class."
  type        = string
  default     = "db.t4g.micro"
}

variable "db_engine_version" {
  description = "RDS PostgreSQL major engine version."
  type        = string
  default     = "16"
}

variable "db_allocated_storage" {
  description = "Initial RDS storage size in GiB."
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "Maximum RDS autoscaling storage size in GiB. Set to 0 to disable storage autoscaling."
  type        = number
  default     = 100
}

variable "db_name" {
  description = "Initial PostgreSQL database name."
  type        = string
  default     = "parabola"
}

variable "db_username" {
  description = "PostgreSQL master username. The password is managed by RDS in Secrets Manager and is never set in Terraform variables."
  type        = string
  default     = "parabola"
}

variable "db_multi_az" {
  description = "Deploy the RDS instance across multiple availability zones."
  type        = bool
  default     = false
}

variable "backup_retention_period" {
  description = "Number of days RDS automated backups are retained (0 disables backups)."
  type        = number
  default     = 7

  validation {
    condition     = var.backup_retention_period >= 0 && var.backup_retention_period <= 35
    error_message = "backup_retention_period must be between 0 and 35 days."
  }
}

variable "deletion_protection" {
  description = "Enable RDS deletion protection."
  type        = bool
  default     = false
}

variable "skip_final_snapshot" {
  description = "Skip the final RDS snapshot when the instance is destroyed."
  type        = bool
  default     = true
}

variable "performance_insights_enabled" {
  description = "Enable RDS Performance Insights."
  type        = bool
  default     = false
}

variable "kms_key_arn" {
  description = "Optional customer-managed KMS key ARN for RDS storage, the RDS master user secret and Secrets Manager access. Defaults to AWS-managed keys."
  type        = string
  default     = null
}

variable "log_retention_days" {
  description = "CloudWatch Logs retention in days for the store, API and worker log groups."
  type        = number
  default     = 30

  validation {
    condition = contains(
      [1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653],
      var.log_retention_days,
    )
    error_message = "log_retention_days must be a retention period supported by CloudWatch Logs."
  }
}

variable "alb_deletion_protection" {
  description = "Enable deletion protection for the load balancers."
  type        = bool
  default     = false
}

variable "operator_cidr_blocks" {
  description = "Optional CIDR blocks allowed to reach the internal store load balancer, for example a VPN or bastion range."
  type        = list(string)
  default     = []
}

variable "enable_container_insights" {
  description = "Enable ECS Container Insights. It adds CloudWatch metrics cost."
  type        = bool
  default     = false
}

variable "tags" {
  description = "Additional tags applied to every resource."
  type        = map(string)
  default     = {}
}
