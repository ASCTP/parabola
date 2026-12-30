output "api_endpoint" {
  description = "Public HTTPS API endpoint."
  value       = module.parabola.api_endpoint
}

output "store_endpoint" {
  description = "Internal HTTPS store endpoint."
  value       = module.parabola.store_endpoint
}

output "database_host" {
  description = "RDS PostgreSQL host."
  value       = module.parabola.database_host
}

output "ecs_cluster_name" {
  description = "ECS cluster name."
  value       = module.parabola.ecs_cluster_name
}
