variable "aws_region" {
  description = "AWS region for the example deployment."
  type        = string
  default     = "us-east-1"
}

variable "image" {
  description = "Container image URI for the Parabola CLI image."
  type        = string
  default     = "ghcr.io/asctp/parabola:0.5.0"
}

variable "certificate_arn" {
  description = "ARN of an existing ACM certificate in aws_region for the API and store HTTPS listeners."
  type        = string
}

variable "store_domain" {
  description = "Public DNS name for the store server. The ACM certificate in certificate_arn must cover this name."
  type        = string
}

variable "api_token_secret_name" {
  description = "Name of an existing Secrets Manager secret holding the API bearer token. Do not pass the token value."
  type        = string
}

variable "store_token_secret_name" {
  description = "Name of an existing Secrets Manager secret holding the store server bearer token. Do not pass the token value."
  type        = string
}
