data "aws_region" "current" {}

data "aws_secretsmanager_secret" "api_token" {
  name = var.api_token_secret_name
}

data "aws_secretsmanager_secret" "store_token" {
  name = var.store_token_secret_name
}

data "aws_secretsmanager_secret" "database_url" {
  name = var.database_url_secret_name
}

data "aws_secretsmanager_secret" "additional" {
  for_each = var.additional_secret_names
  name     = each.value
}

resource "aws_cloudwatch_log_group" "api" {
  name              = "/aws/ecs/${var.name}/api"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

resource "aws_cloudwatch_log_group" "store" {
  name              = "/aws/ecs/${var.name}/store"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

resource "aws_cloudwatch_log_group" "worker" {
  name              = "/aws/ecs/${var.name}/worker"
  retention_in_days = var.log_retention_days
  tags              = local.tags
}

resource "aws_security_group" "alb_api" {
  name        = "${var.name}-alb-api"
  description = "Public API load balancer"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_security_group" "alb_store" {
  name        = "${var.name}-alb-store"
  description = "Internal store load balancer"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_security_group" "api" {
  name        = "${var.name}-api"
  description = "Parabola API tasks"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_security_group" "store" {
  name        = "${var.name}-store"
  description = "Parabola store tasks"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_security_group" "worker" {
  name        = "${var.name}-worker"
  description = "Parabola indexer worker tasks"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_security_group" "db" {
  name        = "${var.name}-db"
  description = "Parabola RDS PostgreSQL instance"
  vpc_id      = var.vpc_id
  ingress     = []
  egress      = []
  tags        = local.tags
}

resource "aws_vpc_security_group_ingress_rule" "alb_api_https" {
  security_group_id = aws_security_group.alb_api.id
  description       = "HTTPS from the internet"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "alb_api_http" {
  security_group_id = aws_security_group.alb_api.id
  description       = "HTTP redirect from the internet"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 80
  to_port           = 80
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "alb_api_to_api" {
  security_group_id            = aws_security_group.alb_api.id
  description                  = "Forward to API tasks"
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = local.api_port
  to_port                      = local.api_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "alb_store_from_api" {
  security_group_id            = aws_security_group.alb_store.id
  description                  = "HTTPS from API tasks"
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 443
  to_port                      = 443
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "alb_store_from_worker" {
  security_group_id            = aws_security_group.alb_store.id
  description                  = "HTTPS from indexer worker tasks"
  referenced_security_group_id = aws_security_group.worker.id
  from_port                    = 443
  to_port                      = 443
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "alb_store_from_operators" {
  for_each = toset(var.operator_cidr_blocks)

  security_group_id = aws_security_group.alb_store.id
  description       = "HTTPS from operator network ${each.value}"
  cidr_ipv4         = each.value
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "alb_store_to_store" {
  security_group_id            = aws_security_group.alb_store.id
  description                  = "Forward to store tasks"
  referenced_security_group_id = aws_security_group.store.id
  from_port                    = local.store_port
  to_port                      = local.store_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "api_from_alb" {
  security_group_id            = aws_security_group.api.id
  description                  = "API traffic from the public load balancer"
  referenced_security_group_id = aws_security_group.alb_api.id
  from_port                    = local.api_port
  to_port                      = local.api_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "api_to_store" {
  security_group_id            = aws_security_group.api.id
  description                  = "Store server traffic"
  referenced_security_group_id = aws_security_group.store.id
  from_port                    = local.store_port
  to_port                      = local.store_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "api_to_db" {
  security_group_id            = aws_security_group.api.id
  description                  = "PostgreSQL traffic"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "api_https" {
  security_group_id = aws_security_group.api.id
  description       = "HTTPS to Arc, Stellar, Circle and AWS APIs"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "store_from_api" {
  security_group_id            = aws_security_group.store.id
  description                  = "Store traffic from API tasks"
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = local.store_port
  to_port                      = local.store_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "store_from_worker" {
  security_group_id            = aws_security_group.store.id
  description                  = "Store traffic from indexer worker tasks"
  referenced_security_group_id = aws_security_group.worker.id
  from_port                    = local.store_port
  to_port                      = local.store_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "store_to_db" {
  security_group_id            = aws_security_group.store.id
  description                  = "PostgreSQL traffic"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "store_https" {
  security_group_id = aws_security_group.store.id
  description       = "HTTPS to AWS APIs such as Secrets Manager"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "worker_to_store" {
  security_group_id            = aws_security_group.worker.id
  description                  = "Store server traffic"
  referenced_security_group_id = aws_security_group.store.id
  from_port                    = local.store_port
  to_port                      = local.store_port
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "worker_to_db" {
  security_group_id            = aws_security_group.worker.id
  description                  = "PostgreSQL traffic"
  referenced_security_group_id = aws_security_group.db.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_egress_rule" "worker_https" {
  security_group_id = aws_security_group.worker.id
  description       = "HTTPS to Arc, Stellar, Circle and AWS APIs"
  cidr_ipv4         = "0.0.0.0/0"
  from_port         = 443
  to_port           = 443
  ip_protocol       = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_api" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from API tasks"
  referenced_security_group_id = aws_security_group.api.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_store" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from store tasks"
  referenced_security_group_id = aws_security_group.store.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_vpc_security_group_ingress_rule" "db_from_worker" {
  security_group_id            = aws_security_group.db.id
  description                  = "PostgreSQL from indexer worker tasks"
  referenced_security_group_id = aws_security_group.worker.id
  from_port                    = 5432
  to_port                      = 5432
  ip_protocol                  = "tcp"
}

resource "aws_db_subnet_group" "this" {
  name       = "${var.name}-db"
  subnet_ids = var.private_subnet_ids
  tags       = local.tags
}

resource "aws_db_instance" "this" {
  identifier                    = "${var.name}-postgres"
  engine                        = "postgres"
  engine_version                = var.db_engine_version
  instance_class                = var.db_instance_class
  allocated_storage             = var.db_allocated_storage
  max_allocated_storage         = var.db_max_allocated_storage
  storage_type                  = "gp3"
  storage_encrypted             = true
  kms_key_id                    = var.kms_key_arn
  db_name                       = var.db_name
  username                      = var.db_username
  manage_master_user_password   = true
  master_user_secret_kms_key_id = var.kms_key_arn
  multi_az                      = var.db_multi_az
  publicly_accessible           = false
  db_subnet_group_name          = aws_db_subnet_group.this.name
  vpc_security_group_ids        = [aws_security_group.db.id]
  backup_retention_period       = var.backup_retention_period
  backup_window                 = "03:00-04:00"
  maintenance_window            = "sun:04:30-sun:05:30"
  copy_tags_to_snapshot         = true
  deletion_protection           = var.deletion_protection
  skip_final_snapshot           = var.skip_final_snapshot
  final_snapshot_identifier     = var.skip_final_snapshot ? null : "${var.name}-final-snapshot"
  auto_minor_version_upgrade    = true
  apply_immediately             = false
  performance_insights_enabled  = var.performance_insights_enabled
  tags                          = local.tags
}

resource "aws_lb" "api" {
  name                       = "${var.name}-api"
  internal                   = false
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb_api.id]
  subnets                    = var.public_subnet_ids
  enable_deletion_protection = var.alb_deletion_protection
  drop_invalid_header_fields = true
  tags                       = local.tags
}

resource "aws_lb" "store" {
  name                       = "${var.name}-store"
  internal                   = true
  load_balancer_type         = "application"
  security_groups            = [aws_security_group.alb_store.id]
  subnets                    = var.private_subnet_ids
  enable_deletion_protection = var.alb_deletion_protection
  drop_invalid_header_fields = true
  tags                       = local.tags
}

resource "aws_lb_target_group" "api" {
  name                 = "${var.name}-api"
  port                 = local.api_port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30
  tags                 = local.tags

  health_check {
    enabled             = true
    path                = "/health"
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_target_group" "store" {
  name                 = "${var.name}-store"
  port                 = local.store_port
  protocol             = "HTTP"
  target_type          = "ip"
  vpc_id               = var.vpc_id
  deregistration_delay = 30
  tags                 = local.tags

  health_check {
    enabled             = true
    path                = "/health"
    protocol            = "HTTP"
    matcher             = "200"
    interval            = 15
    timeout             = 5
    healthy_threshold   = 2
    unhealthy_threshold = 3
  }
}

resource "aws_lb_listener" "api_https" {
  load_balancer_arn = aws_lb.api.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.api.arn
  }
}

resource "aws_lb_listener" "api_http" {
  load_balancer_arn = aws_lb.api.arn
  port              = 80
  protocol          = "HTTP"

  default_action {
    type = "redirect"

    redirect {
      port        = "443"
      protocol    = "HTTPS"
      status_code = "HTTP_301"
    }
  }
}

resource "aws_lb_listener" "store_https" {
  load_balancer_arn = aws_lb.store.arn
  port              = 443
  protocol          = "HTTPS"
  ssl_policy        = "ELBSecurityPolicy-TLS13-1-2-2021-06"
  certificate_arn   = var.certificate_arn

  default_action {
    type             = "forward"
    target_group_arn = aws_lb_target_group.store.arn
  }
}

resource "aws_iam_role" "execution" {
  name = "${var.name}-ecs-execution"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
    ]
  })

  tags = local.tags
}

resource "aws_iam_role_policy_attachment" "execution_managed" {
  role       = aws_iam_role.execution.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy"
}

resource "aws_iam_role_policy" "execution_secrets" {
  name = "${var.name}-execution-secrets"
  role = aws_iam_role.execution.id

  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = local.execution_policy_statements
  })
}

resource "aws_iam_role" "task" {
  name = "${var.name}-ecs-task"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Allow"
        Principal = { Service = "ecs-tasks.amazonaws.com" }
        Action    = "sts:AssumeRole"
      },
    ]
  })

  tags = local.tags
}

resource "aws_ecs_cluster" "this" {
  name = var.name

  setting {
    name  = "containerInsights"
    value = var.enable_container_insights ? "enabled" : "disabled"
  }

  tags = local.tags
}

resource "aws_ecs_task_definition" "api" {
  family                   = "${var.name}-api"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.api_cpu)
  memory                   = tostring(var.api_memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name      = "api"
      image     = var.container_image
      essential = true
      command   = local.api_command

      portMappings = [
        {
          containerPort = local.api_port
          hostPort      = local.api_port
          protocol      = "tcp"
          appProtocol   = "http"
        },
      ]

      environment = [
        for key, value in local.api_environment : {
          name  = key
          value = value
        }
      ]

      secrets = local.api_secrets

      healthCheck = {
        command     = ["CMD", "node", "/opt/parabola/healthcheck.mjs"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 10
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.api.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "api"
          "mode"                  = "non-blocking"
        }
      }
    },
  ])

  tags = local.tags
}

resource "aws_ecs_task_definition" "store" {
  family                   = "${var.name}-store"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.store_cpu)
  memory                   = tostring(var.store_memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name      = "store"
      image     = var.container_image
      essential = true
      command   = local.store_command

      portMappings = [
        {
          containerPort = local.store_port
          hostPort      = local.store_port
          protocol      = "tcp"
          appProtocol   = "http"
        },
      ]

      environment = [
        for key, value in local.store_environment : {
          name  = key
          value = value
        }
      ]

      secrets = local.store_secrets

      healthCheck = {
        command     = ["CMD", "node", "/opt/parabola/healthcheck.mjs"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 10
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.store.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "store"
          "mode"                  = "non-blocking"
        }
      }
    },
  ])

  tags = local.tags
}

resource "aws_ecs_task_definition" "worker" {
  family                   = "${var.name}-worker"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = tostring(var.worker_cpu)
  memory                   = tostring(var.worker_memory)
  execution_role_arn       = aws_iam_role.execution.arn
  task_role_arn            = aws_iam_role.task.arn

  runtime_platform {
    operating_system_family = "LINUX"
    cpu_architecture        = var.cpu_architecture
  }

  container_definitions = jsonencode([
    {
      name      = "worker"
      image     = var.container_image
      essential = true
      command   = local.worker_command

      environment = [
        for key, value in local.worker_environment : {
          name  = key
          value = value
        }
      ]

      secrets = local.worker_secrets

      healthCheck = {
        command     = ["CMD", "node", "/opt/parabola/healthcheck.mjs"]
        interval    = 15
        timeout     = 5
        retries     = 3
        startPeriod = 10
      }

      logConfiguration = {
        logDriver = "awslogs"
        options = {
          "awslogs-group"         = aws_cloudwatch_log_group.worker.name
          "awslogs-region"        = data.aws_region.current.name
          "awslogs-stream-prefix" = "worker"
          "mode"                  = "non-blocking"
        }
      }
    },
  ])

  tags = local.tags
}

resource "aws_ecs_service" "api" {
  name                              = "${var.name}-api"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.api.arn
  desired_count                     = var.api_desired_count
  launch_type                       = "FARGATE"
  platform_version                  = "LATEST"
  health_check_grace_period_seconds = 30
  enable_execute_command            = false

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.api.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.api.arn
    container_name   = "api"
    container_port   = local.api_port
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  tags = local.tags

  depends_on = [
    aws_db_instance.this,
    aws_iam_role_policy_attachment.execution_managed,
    aws_iam_role_policy.execution_secrets,
    aws_lb_listener.api_https,
    aws_lb_listener.api_http,
  ]
}

resource "aws_ecs_service" "store" {
  name                              = "${var.name}-store"
  cluster                           = aws_ecs_cluster.this.id
  task_definition                   = aws_ecs_task_definition.store.arn
  desired_count                     = var.store_desired_count
  launch_type                       = "FARGATE"
  platform_version                  = "LATEST"
  health_check_grace_period_seconds = 30
  enable_execute_command            = false

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.store.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.store.arn
    container_name   = "store"
    container_port   = local.store_port
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  tags = local.tags

  depends_on = [
    aws_db_instance.this,
    aws_iam_role_policy_attachment.execution_managed,
    aws_iam_role_policy.execution_secrets,
    aws_lb_listener.store_https,
  ]
}

resource "aws_ecs_service" "worker" {
  name                   = "${var.name}-worker"
  cluster                = aws_ecs_cluster.this.id
  task_definition        = aws_ecs_task_definition.worker.arn
  desired_count          = var.worker_desired_count
  launch_type            = "FARGATE"
  platform_version       = "LATEST"
  enable_execute_command = false

  network_configuration {
    subnets          = var.private_subnet_ids
    security_groups  = [aws_security_group.worker.id]
    assign_public_ip = false
  }

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  tags = local.tags

  depends_on = [
    aws_db_instance.this,
    aws_iam_role_policy_attachment.execution_managed,
    aws_iam_role_policy.execution_secrets,
  ]
}
