mock_provider "aws" {
  mock_resource "aws_lb" {
    defaults = {
      arn      = "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/parabola-mock/0123456789abcdef"
      dns_name = "parabola-mock-123456789.us-east-1.elb.amazonaws.com"
    }
  }

  mock_resource "aws_lb_target_group" {
    defaults = {
      arn = "arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/parabola-mock/0123456789abcdef"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = {
      arn = "arn:aws:iam::123456789012:role/parabola-mock"
    }
  }

  mock_resource "aws_ecs_task_definition" {
    defaults = {
      arn = "arn:aws:ecs:us-east-1:123456789012:task-definition/parabola-mock:1"
    }
  }

  mock_data "aws_secretsmanager_secret" {
    defaults = {
      arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:parabola-mock"
    }
  }

  mock_resource "aws_db_instance" {
    defaults = {
      endpoint = "parabola-db.mock.us-east-1.rds.amazonaws.com:5432"
      master_user_secret = [
        {
          secret_arn = "arn:aws:secretsmanager:us-east-1:123456789012:secret:parabola-db-mock"
        }
      ]
    }
  }

  mock_data "aws_availability_zones" {
    defaults = {
      names = ["us-east-1a", "us-east-1b", "us-east-1c"]
    }
  }

  mock_data "aws_region" {
    defaults = {
      name = "us-east-1"
    }
  }
}

run "module_plan" {
  command = apply

  variables {
    image                   = "ghcr.io/asctp/parabola:0.5.0"
    vpc_id                  = "vpc-0123456789abcdef0"
    private_subnet_ids      = ["subnet-aaaaaaaaaaaaaaaa1", "subnet-aaaaaaaaaaaaaaaa2"]
    public_subnet_ids       = ["subnet-bbbbbbbbbbbbbbbb1", "subnet-bbbbbbbbbbbbbbbb2"]
    certificate_arn         = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    store_domain            = "store.parabola.example.com"
    api_token_secret_name   = "parabola/api-token"
    store_token_secret_name = "parabola/store-token"
  }

  assert {
    condition     = startswith(output.api_url, "https://")
    error_message = "api_url must be an HTTPS endpoint."
  }

  assert {
    condition     = startswith(output.store_url, "https://")
    error_message = "store_url must be an HTTPS endpoint."
  }

  assert {
    condition     = length(output.db_instance_endpoint) > 0
    error_message = "db_instance_endpoint must be populated."
  }

  assert {
    condition     = length(output.db_master_user_secret_arn) > 0
    error_message = "db_master_user_secret_arn must be the ARN of the RDS managed secret."
  }
}

run "rejects_unknown_network" {
  command = plan

  variables {
    image                   = "ghcr.io/asctp/parabola:0.5.0"
    network                 = "devnet"
    vpc_id                  = "vpc-0123456789abcdef0"
    private_subnet_ids      = ["subnet-aaaaaaaaaaaaaaaa1", "subnet-aaaaaaaaaaaaaaaa2"]
    public_subnet_ids       = ["subnet-bbbbbbbbbbbbbbbb1", "subnet-bbbbbbbbbbbbbbbb2"]
    certificate_arn         = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    store_domain            = "store.parabola.example.com"
    api_token_secret_name   = "parabola/api-token"
    store_token_secret_name = "parabola/store-token"
  }

  expect_failures = [var.network]
}

run "rejects_invalid_certificate" {
  command = plan

  variables {
    image                   = "ghcr.io/asctp/parabola:0.5.0"
    vpc_id                  = "vpc-0123456789abcdef0"
    private_subnet_ids      = ["subnet-aaaaaaaaaaaaaaaa1", "subnet-aaaaaaaaaaaaaaaa2"]
    public_subnet_ids       = ["subnet-bbbbbbbbbbbbbbbb1", "subnet-bbbbbbbbbbbbbbbb2"]
    certificate_arn         = "not-a-certificate-arn"
    store_domain            = "store.parabola.example.com"
    api_token_secret_name   = "parabola/api-token"
    store_token_secret_name = "parabola/store-token"
  }

  expect_failures = [var.certificate_arn]
}

run "minimal_example_plans" {
  command = apply

  module {
    source = "../../examples/minimal"
  }

  variables {
    certificate_arn         = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    store_domain            = "store.parabola.example.com"
    api_token_secret_name   = "parabola/api-token"
    store_token_secret_name = "parabola/store-token"
  }

  assert {
    condition     = startswith(output.api_url, "https://")
    error_message = "minimal example must expose the API over HTTPS."
  }

  assert {
    condition     = startswith(output.store_url, "https://")
    error_message = "minimal example must expose the internal store over HTTPS."
  }

  assert {
    condition     = length(output.db_master_user_secret_arn) > 0
    error_message = "minimal example must output the database secret ARN, not a secret value."
  }
}

run "high_availability_example_plans" {
  command = apply

  module {
    source = "../../examples/high-availability"
  }

  variables {
    certificate_arn         = "arn:aws:acm:us-east-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
    store_domain            = "store.parabola.example.com"
    api_token_secret_name   = "parabola/api-token"
    store_token_secret_name = "parabola/store-token"
  }

  assert {
    condition     = startswith(output.api_url, "https://")
    error_message = "high availability example must expose the API over HTTPS."
  }

  assert {
    condition     = startswith(output.store_url, "https://")
    error_message = "high availability example must expose the internal store over HTTPS."
  }

  assert {
    condition     = length(output.db_instance_endpoint) > 0
    error_message = "high availability example must output the database endpoint."
  }
}
