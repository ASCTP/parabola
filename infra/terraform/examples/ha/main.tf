terraform {
  required_version = ">= 1.7.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = ">= 5.40.0, < 6.0.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

locals {
  tags                 = { Project = "parabola", Example = "ha" }
  azs                  = var.availability_zones
  public_subnet_cidrs  = [for index in range(length(local.azs)) : cidrsubnet(var.vpc_cidr, 8, index)]
  private_subnet_cidrs = [for index in range(length(local.azs)) : cidrsubnet(var.vpc_cidr, 8, index + 10)]
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = merge(local.tags, { Name = "${var.name}-vpc" })
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-igw" })
}

resource "aws_subnet" "public" {
  count                   = length(local.azs)
  vpc_id                  = aws_vpc.this.id
  cidr_block              = local.public_subnet_cidrs[count.index]
  availability_zone       = local.azs[count.index]
  map_public_ip_on_launch = true
  tags                    = merge(local.tags, { Name = "${var.name}-public-${count.index}" })
}

resource "aws_subnet" "private" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.this.id
  cidr_block        = local.private_subnet_cidrs[count.index]
  availability_zone = local.azs[count.index]
  tags              = merge(local.tags, { Name = "${var.name}-private-${count.index}" })
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-public" })

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }
}

resource "aws_route_table_association" "public" {
  count          = length(local.azs)
  subnet_id      = aws_subnet.public[count.index].id
  route_table_id = aws_route_table.public.id
}

resource "aws_eip" "nat" {
  count  = length(local.azs)
  domain = "vpc"
  tags   = merge(local.tags, { Name = "${var.name}-nat-${count.index}" })
}

resource "aws_nat_gateway" "this" {
  count         = length(local.azs)
  allocation_id = aws_eip.nat[count.index].id
  subnet_id     = aws_subnet.public[count.index].id
  tags          = merge(local.tags, { Name = "${var.name}-nat-${count.index}" })

  depends_on = [aws_internet_gateway.this]
}

resource "aws_route_table" "private" {
  count  = length(local.azs)
  vpc_id = aws_vpc.this.id
  tags   = merge(local.tags, { Name = "${var.name}-private-${count.index}" })

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.this[count.index].id
  }
}

resource "aws_route_table_association" "private" {
  count          = length(local.azs)
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private[count.index].id
}

module "parabola" {
  source = "../.."

  name                     = "${var.name}-ha"
  vpc_id                   = aws_vpc.this.id
  private_subnet_ids       = aws_subnet.private[*].id
  public_subnet_ids        = aws_subnet.public[*].id
  certificate_arn          = var.certificate_arn
  container_image          = var.container_image
  network                  = var.network
  arc_start_block          = var.arc_start_block
  stellar_start_ledger     = var.stellar_start_ledger
  api_token_secret_name    = var.api_token_secret_name
  store_token_secret_name  = var.store_token_secret_name
  database_url_secret_name = var.database_url_secret_name

  api_desired_count    = 2
  store_desired_count  = 2
  worker_desired_count = 3

  api_cpu       = 512
  api_memory    = 1024
  store_cpu     = 512
  store_memory  = 1024
  worker_cpu    = 1024
  worker_memory = 2048

  db_instance_class            = "db.r6g.large"
  db_allocated_storage         = 100
  db_max_allocated_storage     = 1000
  db_multi_az                  = true
  backup_retention_period      = 14
  deletion_protection          = true
  skip_final_snapshot          = false
  performance_insights_enabled = true
  log_retention_days           = 90
  alb_deletion_protection      = true
  enable_container_insights    = true
  operator_cidr_blocks         = var.operator_cidr_blocks

  tags = local.tags
}
