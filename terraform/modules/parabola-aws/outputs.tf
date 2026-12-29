output "api_url" {
  description = "HTTPS URL of the public API load balancer."
  value       = "https://${aws_lb.api.dns_name}"
}

output "api_alb_dns_name" {
  description = "DNS name of the public API load balancer."
  value       = aws_lb.api.dns_name
}

output "store_url" {
  description = "HTTPS URL of the internal store server for clients inside the VPC, built from store_domain."
  value       = "https://${var.store_domain}"
}

output "store_alb_dns_name" {
  description = "DNS name of the internal store server load balancer."
  value       = aws_lb.store.dns_name
}

output "ecs_cluster_name" {
  description = "Name of the ECS cluster running the three Parabola roles."
  value       = aws_ecs_cluster.this.name
}

output "api_service_name" {
  description = "Name of the ECS service running the API role."
  value       = aws_ecs_service.api.name
}

output "worker_service_name" {
  description = "Name of the ECS service running the indexer worker role."
  value       = aws_ecs_service.worker.name
}

output "store_service_name" {
  description = "Name of the ECS service running the store server role."
  value       = aws_ecs_service.store.name
}

output "db_instance_identifier" {
  description = "Identifier of the RDS PostgreSQL instance."
  value       = aws_db_instance.this.identifier
}

output "db_instance_endpoint" {
  description = "Host and port of the RDS PostgreSQL instance."
  value       = aws_db_instance.this.endpoint
}

output "db_master_user_secret_arn" {
  description = "ARN of the Secrets Manager secret that RDS manages for the master user credentials. The secret value is never exposed as an output."
  value       = aws_db_instance.this.master_user_secret[0].secret_arn
}

output "log_group_names" {
  description = "CloudWatch log group names for the API, worker, and store server roles."
  value = {
    api    = aws_cloudwatch_log_group.api.name
    worker = aws_cloudwatch_log_group.worker.name
    store  = aws_cloudwatch_log_group.store.name
  }
}
