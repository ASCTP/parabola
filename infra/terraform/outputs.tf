output "api_endpoint" {
  description = "HTTPS endpoint of the public Parabola API load balancer."
  value       = "https://${aws_lb.api.dns_name}"
}

output "store_endpoint" {
  description = "HTTPS endpoint of the internal Parabola store load balancer."
  value       = "https://${aws_lb.store.dns_name}"
}

output "api_load_balancer_dns_name" {
  description = "DNS name of the public API load balancer."
  value       = aws_lb.api.dns_name
}

output "store_load_balancer_dns_name" {
  description = "DNS name of the internal store load balancer."
  value       = aws_lb.store.dns_name
}

output "database_host" {
  description = "RDS PostgreSQL host name."
  value       = aws_db_instance.this.address
}

output "database_port" {
  description = "RDS PostgreSQL port."
  value       = aws_db_instance.this.port
}

output "database_name" {
  description = "Initial PostgreSQL database name."
  value       = aws_db_instance.this.db_name
}

output "database_instance_arn" {
  description = "ARN of the RDS PostgreSQL instance."
  value       = aws_db_instance.this.arn
}

output "ecs_cluster_name" {
  description = "Name of the ECS cluster running the three roles."
  value       = aws_ecs_cluster.this.name
}

output "ecs_service_names" {
  description = "Map of role name to ECS service name."
  value = {
    api    = aws_ecs_service.api.name
    store  = aws_ecs_service.store.name
    worker = aws_ecs_service.worker.name
  }
}

output "log_group_names" {
  description = "Map of role name to CloudWatch log group name."
  value = {
    api    = aws_cloudwatch_log_group.api.name
    store  = aws_cloudwatch_log_group.store.name
    worker = aws_cloudwatch_log_group.worker.name
  }
}

output "api_target_group_arn" {
  description = "ARN of the API target group."
  value       = aws_lb_target_group.api.arn
}

output "store_target_group_arn" {
  description = "ARN of the store target group."
  value       = aws_lb_target_group.store.arn
}
