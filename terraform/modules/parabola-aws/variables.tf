variable "name" {
  description = "Name prefix for all resources created by this module."
  type        = string
  default     = "parabola"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name))
    error_message = "name must start with a lowercase letter, contain only lowercase letters, digits, and hyphens, and be 2 to 21 characters long so derived ALB and target group names fit within 32 characters."
  }
}

variable "network" {
  description = "Parabola network the services target: mainnet or testnet."
  type        = string
  default     = "mainnet"

  validation {
    condition     = contains(["mainnet", "testnet"], var.network)
    error_message = "network must be mainnet or testnet."
  }
}

variable "image" {
  description = "Container image URI for the Parabola CLI image that runs the API, worker, and store server roles."
  type        = string
}

variable "api_command" {
  description = "Command passed to the image entry point for the API role."
  type        = list(string)
  default     = ["serve", "--host", "0.0.0.0", "--port", "8787"]
}

variable "worker_command" {
  description = "Command passed to the image entry point for the indexer worker role. Override when the image's PostgreSQL worker entry point differs from the default CLI arguments."
  type        = list(string)
  default     = ["sync", "--watch"]
}

variable "store_command" {
  description = "Command passed to the image entry point for the store server role."
  type        = list(string)
  default     = ["store", "--host", "0.0.0.0", "--port", "8788"]
}

variable "vpc_id" {
  description = "VPC where the services, database, and internal load balancer run."
  type        = string
}

variable "private_subnet_ids" {
  description = "Private subnets in at least two availability zones for the ECS tasks, RDS instance, and internal store load balancer."
  type        = list(string)

  validation {
    condition     = length(var.private_subnet_ids) >= 2 && length(distinct(var.private_subnet_ids)) == length(var.private_subnet_ids)
    error_message = "private_subnet_ids must contain at least two distinct subnet ids in different availability zones."
  }
}

variable "public_subnet_ids" {
  description = "Public subnets in at least two availability zones for the public API load balancer."
  type        = list(string)

  validation {
    condition     = length(var.public_subnet_ids) >= 2 && length(distinct(var.public_subnet_ids)) == length(var.public_subnet_ids)
    error_message = "public_subnet_ids must contain at least two distinct subnet ids in different availability zones."
  }
}

variable "certificate_arn" {
  description = "ARN of an existing ACM certificate used by the public API and internal store HTTPS listeners."
  type        = string

  validation {
    condition     = can(regex("^arn:aws[a-z-]*:acm:[a-z0-9-]+:[0-9]{12}:certificate/.+$", var.certificate_arn))
    error_message = "certificate_arn must be a valid ACM certificate ARN in the same region as the load balancers."
  }
}

variable "store_domain" {
  description = "Public DNS name that serves the store server over HTTPS. The ACM certificate in certificate_arn must cover this name. The module does not create the DNS record that points this name at the internal store load balancer."
  type        = string

  validation {
    condition     = can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$", var.store_domain))
    error_message = "store_domain must be a fully qualified domain name without a scheme, port, or path, for example store.parabola.example.com."
  }
}

variable "api_token_secret_name" {
  description = "Name of an existing AWS Secrets Manager secret whose value is the API bearer token. Provide the secret name, never the token value."
  type        = string
}

variable "store_token_secret_name" {
  description = "Name of an existing AWS Secrets Manager secret whose value is the store server bearer token. Provide the secret name, never the token value."
  type        = string
}

variable "api_desired_count" {
  description = "Desired number of API tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.api_desired_count >= 1 && floor(var.api_desired_count) == var.api_desired_count
    error_message = "api_desired_count must be a positive integer."
  }
}

variable "worker_desired_count" {
  description = "Desired number of indexer worker tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.worker_desired_count >= 1 && floor(var.worker_desired_count) == var.worker_desired_count
    error_message = "worker_desired_count must be a positive integer."
  }
}

variable "store_desired_count" {
  description = "Desired number of store server tasks."
  type        = number
  default     = 1

  validation {
    condition     = var.store_desired_count >= 1 && floor(var.store_desired_count) == var.store_desired_count
    error_message = "store_desired_count must be a positive integer."
  }
}

variable "api_task_cpu" {
  description = "Fargate CPU units for each API task."
  type        = number
  default     = 512
}

variable "api_task_memory" {
  description = "Fargate memory in MiB for each API task."
  type        = number
  default     = 1024
}

variable "worker_task_cpu" {
  description = "Fargate CPU units for each worker task."
  type        = number
  default     = 512
}

variable "worker_task_memory" {
  description = "Fargate memory in MiB for each worker task."
  type        = number
  default     = 1024
}

variable "store_task_cpu" {
  description = "Fargate CPU units for each store server task."
  type        = number
  default     = 512
}

variable "store_task_memory" {
  description = "Fargate memory in MiB for each store server task."
  type        = number
  default     = 1024
}

variable "assign_public_ip" {
  description = "Assign public IP addresses to ECS tasks. Keep false when tasks run in private subnets behind a NAT gateway."
  type        = bool
  default     = false
}

variable "container_insights" {
  description = "Enable CloudWatch Container Insights for the ECS cluster. Adds CloudWatch costs."
  type        = bool
  default     = false
}

variable "allowed_ingress_cidrs" {
  description = "CIDR blocks allowed to reach the public API load balancer on HTTPS."
  type        = list(string)
  default     = ["0.0.0.0/0"]
}

variable "ssl_policy" {
  description = "ELB security policy for both HTTPS listeners."
  type        = string
  default     = "ELBSecurityPolicy-TLS13-1-2-2021-06"
}

variable "enable_deletion_protection" {
  description = "Enable deletion protection on both load balancers."
  type        = bool
  default     = false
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
  description = "Initial RDS storage in GiB."
  type        = number
  default     = 20
}

variable "db_max_allocated_storage" {
  description = "Maximum autoscaled RDS storage in GiB."
  type        = number
  default     = 100
}

variable "db_backup_retention_period" {
  description = "Number of days automated RDS backups are retained."
  type        = number
  default     = 7

  validation {
    condition     = var.db_backup_retention_period >= 1 && var.db_backup_retention_period <= 35
    error_message = "db_backup_retention_period must be between 1 and 35 days."
  }
}

variable "db_multi_az" {
  description = "Run RDS PostgreSQL across two availability zones."
  type        = bool
  default     = false
}

variable "db_deletion_protection" {
  description = "Protect the RDS instance from accidental deletion."
  type        = bool
  default     = false
}

variable "db_skip_final_snapshot" {
  description = "Skip the final RDS snapshot when the instance is destroyed."
  type        = bool
  default     = false
}

variable "db_name" {
  description = "Name of the PostgreSQL database created for Parabola."
  type        = string
  default     = "parabola"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.db_name))
    error_message = "db_name must start with a lowercase letter and contain only lowercase letters, digits, and underscores."
  }
}

variable "db_username" {
  description = "Master username for the PostgreSQL database. The password is generated and stored by RDS in Secrets Manager."
  type        = string
  default     = "parabola"

  validation {
    condition     = can(regex("^[a-z][a-z0-9_]{0,62}$", var.db_username))
    error_message = "db_username must start with a lowercase letter and contain only lowercase letters, digits, and underscores."
  }
}

variable "db_port" {
  description = "PostgreSQL port."
  type        = number
  default     = 5432

  validation {
    condition     = var.db_port >= 1150 && var.db_port <= 65535
    error_message = "db_port must be between 1150 and 65535."
  }
}

variable "kms_key_arn" {
  description = "Optional customer managed KMS key ARN used for RDS storage encryption, the RDS master password secret, and CloudWatch log groups. When null, AWS managed keys are used."
  type        = string
  default     = null
}

variable "log_retention_days" {
  description = "CloudWatch log retention in days for the API, worker, and store server log groups."
  type        = number
  default     = 30

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.log_retention_days)
    error_message = "log_retention_days must be a retention period supported by CloudWatch Logs."
  }
}

variable "tags" {
  description = "Additional tags applied to every resource created by the module."
  type        = map(string)
  default     = {}
}
