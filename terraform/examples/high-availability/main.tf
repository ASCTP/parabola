terraform {
  required_version = ">= 1.7.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.60.0, < 7.0.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 3)
}

resource "aws_vpc" "this" {
  cidr_block           = "10.30.0.0/16"
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "parabola-ha" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "parabola-ha" }
}

resource "aws_subnet" "public" {
  count                   = 3
  vpc_id                  = aws_vpc.this.id
  cidr_block              = cidrsubnet(aws_vpc.this.cidr_block, 8, count.index)
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = false
  tags                    = { Name = "parabola-ha-public-${count.index}" }
}

resource "aws_subnet" "private" {
  count             = 3
  vpc_id            = aws_vpc.this.id
  cidr_block        = cidrsubnet(aws_vpc.this.cidr_block, 8, count.index + 10)
  availability_zone = local.azs[count.index]
  tags              = { Name = "parabola-ha-private-${count.index}" }
}

resource "aws_eip" "nat" {
  count  = 3
  domain = "vpc"
  tags   = { Name = "parabola-ha-nat-${count.index}" }
}

resource "aws_nat_gateway" "this" {
  count         = 3
  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id
  tags          = { Name = "parabola-ha-nat-${count.index}" }

  depends_on = [aws_internet_gateway.this]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = "parabola-ha-public" }

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  count          = 3
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  count  = 3
  vpc_id = aws_vpc.this.id
  tags   = { Name = "parabola-ha-private-${count.index}" }

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.this[count.index].id
  }
}

resource "aws_route_table_association" "private" {
  count          = 3
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private[count.index].id
}

module "parabola" {
  source = "../../modules/parabola-aws"

  name                    = "parabola-ha"
  network                 = "mainnet"
  image                   = var.image
  vpc_id                  = aws_vpc.this.id
  private_subnet_ids      = aws_subnet.private[*].id
  public_subnet_ids       = aws_subnet.public[*].id
  certificate_arn         = var.certificate_arn
  store_domain            = var.store_domain
  api_token_secret_name   = var.api_token_secret_name
  store_token_secret_name = var.store_token_secret_name

  api_desired_count    = 2
  worker_desired_count = 2
  store_desired_count  = 2

  api_task_cpu       = 1024
  api_task_memory    = 2048
  worker_task_cpu    = 1024
  worker_task_memory = 2048
  store_task_cpu     = 512
  store_task_memory  = 1024

  container_insights         = true
  enable_deletion_protection = true

  db_instance_class          = "db.t4g.small"
  db_allocated_storage       = 50
  db_max_allocated_storage   = 200
  db_backup_retention_period = 30
  db_multi_az                = true
  db_deletion_protection     = true
  db_skip_final_snapshot     = false
  log_retention_days         = 90

  tags = {
    Example = "high-availability"
  }
}
