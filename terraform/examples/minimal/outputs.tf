output "api_url" {
  description = "HTTPS URL of the public API load balancer."
  value       = module.parabola.api_url
}

output "store_url" {
  description = "HTTPS URL of the internal store load balancer."
  value       = module.parabola.store_url
}

output "db_instance_endpoint" {
  description = "Host and port of the RDS PostgreSQL instance."
  value       = module.parabola.db_instance_endpoint
}

output "db_master_user_secret_arn" {
  description = "ARN of the Secrets Manager secret holding the RDS master user credentials."
  value       = module.parabola.db_master_user_secret_arn
}
