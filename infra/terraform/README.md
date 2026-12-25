# Parabola AWS Terraform module

This module creates a complete Parabola deployment on AWS: networking hooks for an existing
VPC, ECS Fargate services for the `store`, `api` and `worker` roles using the published
container image, an encrypted RDS PostgreSQL instance with automated backups, least-privilege
security groups, CloudWatch log groups with retention, load balancers and Secrets Manager
references. It creates no secret values and has no secret defaults in variables or outputs.

See [the deployment guide](../../docs/terraform.md) for the apply runbook, testnet transfer
checklist and estimated monthly cost drivers.

## Architecture

- **Public API**: internet-facing Application Load Balancer on HTTPS 443 (HTTP 80 redirects to
  HTTPS) forwarding to the `api` ECS service on port 8787. The target group health check uses
  `GET /health`.
- **Internal store**: internal Application Load Balancer on HTTPS 443 forwarding to the `store`
  ECS service on port 8788. It is reachable only from the API and worker security groups, plus
  any `operator_cidr_blocks` you supply.
- **Services**: three ECS Fargate services in private subnets:
  - `store`: `parabola store --host 0.0.0.0 --port 8788 --store-dir /data/transfers --cursor-dir /data/cursors`
  - `api`: `parabola serve --host 0.0.0.0 --port 8787 --store-dir /data/transfers --cursor-dir /data/cursors`
  - `worker`: `parabola sync --watch --network=<network> --store-dir=/data/transfers --cursor-dir=/data/cursors --arc-start-block=<n> --stellar-start-ledger=<n>`
- **Database**: RDS PostgreSQL in private subnets, encrypted at rest (`storage_encrypted = true`),
  not publicly accessible, with automated backups controlled by `backup_retention_period`.
  The master password is managed by RDS in Secrets Manager (`manage_master_user_password = true`)
  and is never set in a Terraform variable or output.
- **Logs**: one CloudWatch log group per role with `log_retention_days` retention.
- **Secrets**: `api_token_secret_name`, `store_token_secret_name` and
  `database_url_secret_name` are looked up with `data.aws_secretsmanager_secret`, and the ECS
  task definitions reference the resulting ARNs through the `secrets` block. The values never
  pass through Terraform variables, outputs or the task definition's plain `environment`.
  `additional_secret_names` injects more environment variables from Secrets Manager into every
  role.
- **Security groups**: rules are created as standalone `aws_vpc_security_group_*_rule` resources
  with explicit egress. Only 443/80 on the public ALB, 8787 between the public ALB and API, 8788
  between the internal ALB/API/worker and store, 5432 to RDS, and outbound 443 for Arc, Stellar,
  Circle and AWS APIs are allowed.

### PostgreSQL stores and workers

The task definitions inject `DATABASE_URL` from Secrets Manager into the store, API and worker
containers so an image that uses the PostgreSQL stores (as in `examples/service`, which ships
`PostgresTransferStore` and `PostgresIndexerCursorStore`) can coordinate several worker tasks
through the RDS instance. RDS is configured with the PostgreSQL engine, and the database
security group accepts port 5432 only from the three task security groups.

The published `ghcr.io/asctp/parabola` CLI image on the current baseline uses file-backed stores
and the HTTP store server as the single store authority; its CLI does not yet read
`DATABASE_URL`. For that image the `store` service remains the store authority shared over the
internal ALB, and multiple `worker` tasks talk to the store service. An image built with the
reference PostgreSQL stores can use `DATABASE_URL` directly for multi-worker coordination
without changing the module.

## Usage

```hcl
module "parabola" {
  source  = "path/to/infra/terraform"
  name    = "parabola"
  vpc_id  = aws_vpc.this.id
  private_subnet_ids = aws_subnet.private[*].id
  public_subnet_ids  = aws_subnet.public[*].id
  certificate_arn    = var.certificate_arn

  api_token_secret_name    = "parabola/api-token"
  store_token_secret_name  = "parabola/store-token"
  database_url_secret_name = "parabola/database-url"

  container_image = "ghcr.io/asctp/parabola:latest"
  network         = "testnet"
}
```

Use the [minimal example](examples/minimal) for a single-AZ development or staging deployment
and the [high availability example](examples/ha) for a multi-AZ deployment with three NAT
gateways, Multi-AZ RDS, multiple tasks per role, deletion protection, longer backups and log
retention.

### Prerequisites

1. An existing VPC with at least two private subnets (in different availability zones) and
   two public subnets. Private subnets need outbound internet access, for example through the
   NAT gateways created by the examples, or equivalent VPC endpoints.
2. An ACM certificate covering the API and store load balancer DNS names (or custom hostnames
   pointing at them). Pass its ARN as `certificate_arn`.
3. Secrets Manager secrets named by `api_token_secret_name`, `store_token_secret_name` and
   `database_url_secret_name`. Create them before `terraform apply`; the module looks them up by
   name and only stores their ARNs.

## Inputs

| Name | Description | Default |
| --- | --- | --- |
| `name` | Prefix for all resource names | `"parabola"` |
| `vpc_id` | Existing VPC ID | required |
| `private_subnet_ids` | Private subnet IDs (at least two) | required |
| `public_subnet_ids` | Public subnet IDs (at least two) | required |
| `certificate_arn` | ACM certificate ARN for HTTPS listeners | required |
| `container_image` | Parabola image for all three roles | `"ghcr.io/asctp/parabola:latest"` |
| `network` | `testnet` or `mainnet` | `"testnet"` |
| `arc_start_block` | Arc block the worker starts from | `1` |
| `stellar_start_ledger` | Stellar ledger the worker starts from | `1` |
| `api_token_secret_name` | Secrets Manager secret name for the API token | required |
| `store_token_secret_name` | Secrets Manager secret name for the store token | required |
| `database_url_secret_name` | Secrets Manager secret name for `DATABASE_URL` | required |
| `additional_secret_names` | Map of env var name to secret name injected into every task | `{}` |
| `api_desired_count` | API task count | `1` |
| `store_desired_count` | Store task count | `1` |
| `worker_desired_count` | Indexer worker task count | `1` |
| `api_cpu` / `api_memory` | API Fargate CPU units / MiB | `256` / `512` |
| `store_cpu` / `store_memory` | Store Fargate CPU units / MiB | `256` / `512` |
| `worker_cpu` / `worker_memory` | Worker Fargate CPU units / MiB | `512` / `1024` |
| `cpu_architecture` | `X86_64` or `ARM64` | `"X86_64"` |
| `db_instance_class` | RDS instance class | `"db.t4g.micro"` |
| `db_engine_version` | RDS PostgreSQL major version | `"16"` |
| `db_allocated_storage` | Initial storage in GiB | `20` |
| `db_max_allocated_storage` | Maximum autoscaling storage in GiB (0 disables) | `100` |
| `db_name` | Initial database name | `"parabola"` |
| `db_username` | PostgreSQL master username | `"parabola"` |
| `db_multi_az` | Multi-AZ RDS | `false` |
| `backup_retention_period` | Automated backup retention days (0-35) | `7` |
| `deletion_protection` | RDS deletion protection | `false` |
| `skip_final_snapshot` | Skip final RDS snapshot on destroy | `true` |
| `performance_insights_enabled` | RDS Performance Insights | `false` |
| `kms_key_arn` | Optional customer-managed KMS key ARN | `null` |
| `log_retention_days` | CloudWatch Logs retention days | `30` |
| `alb_deletion_protection` | Load balancer deletion protection | `false` |
| `operator_cidr_blocks` | CIDRs allowed to reach the internal store ALB | `[]` |
| `enable_container_insights` | ECS Container Insights | `false` |
| `tags` | Extra tags applied to resources | `{}` |

No variable has a secret value default, and no output returns a secret value.

## Outputs

| Name | Description |
| --- | --- |
| `api_endpoint` | HTTPS endpoint of the public API load balancer |
| `store_endpoint` | HTTPS endpoint of the internal store load balancer |
| `api_load_balancer_dns_name` | Public API load balancer DNS name |
| `store_load_balancer_dns_name` | Internal store load balancer DNS name |
| `database_host` | RDS PostgreSQL host name |
| `database_port` | RDS PostgreSQL port |
| `database_name` | Initial database name |
| `database_instance_arn` | RDS instance ARN |
| `ecs_cluster_name` | ECS cluster name |
| `ecs_service_names` | Map of role to ECS service name |
| `log_group_names` | Map of role to CloudWatch log group name |
| `api_target_group_arn` | API target group ARN |
| `store_target_group_arn` | Store target group ARN |

## Validation in CI

`.github/workflows/terraform.yml` runs on changes under `infra/terraform` and:

1. `terraform fmt -check -recursive`
2. `terraform init -backend=false` and `terraform validate` for the module
3. `tflint --init` and `tflint --recursive` with the AWS ruleset
4. `terraform validate` and `terraform test` for both examples

Each example's `plan.tftest.hcl` uses Terraform's `mock_provider "aws" {}` with
`command = plan`, so both the minimal and high availability configurations are planned against a
mocked AWS provider without credentials or real AWS calls.

## Cost drivers

Estimated monthly costs for `us-east-1`, on-demand list prices, 730 hours per month, excluding
taxes and free tier. Treat these as order-of-magnitude drivers, not a quote; verify with the AWS
pricing calculator for your region and traffic.

| Driver | Minimal example | High availability example | Notes |
| --- | --- | --- | --- |
| ECS Fargate tasks | ~$36/month | ~$180/month | vCPU $0.04048/hour and memory $0.004445/GB-hour. Minimal: 0.25 vCPU/0.5 GB API, 0.25/0.5 store, 0.5/1 GB worker. HA: 0.5/1 GB API x2, 0.5/1 GB store x2, 1/2 GB worker x3 |
| RDS PostgreSQL | ~$15-25/month | ~$380-430/month | `db.t4g.micro` single-AZ with 20 GiB gp3 vs `db.r6g.large` Multi-AZ with 100 GiB gp3; Multi-AZ roughly doubles instance and storage cost |
| RDS backups and snapshots | a few dollars | ~$10-30+ | Backup storage beyond the free allowance of the provisioned size; retention 7 vs 14 days and snapshot copy |
| Application Load Balancers | ~$35-55/month | ~$35-55/month | Two ALBs (public API and internal store) at ~$16.43/month each plus LCU charges; HA adds more targets and cross-AZ traffic |
| NAT Gateway | ~$33/month + data | ~$99/month + data | ~$32.85/month per NAT gateway plus $0.045/GB processed; one NAT in minimal, one per AZ in HA |
| CloudWatch Logs | small, traffic dependent | higher | $0.50/GB ingested and $0.03/GB-month stored; retention 30 vs 90 days caps stored volume |
| Secrets Manager | ~$1.20/month | ~$1.20/month | $0.40 per secret per month for the three default secret references, plus API request charges at scale |
| Optional extras | off | on | ECS Container Insights, Performance Insights, KMS customer-managed keys, RDS storage autoscaling and public IPv4/EIP charges add cost when enabled |

The largest cost levers are RDS instance size and Multi-AZ, Fargate task counts and sizes, NAT
gateway count and traffic processing, and log volume and retention. Destroying an example with
`deletion_protection = true` or `skip_final_snapshot = false` requires disabling those settings
first.
