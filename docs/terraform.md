# AWS deployment with Terraform

The Terraform module in [`infra/terraform`](../infra/terraform) creates a Parabola deployment on
AWS using the published container image:

- ECS Fargate services for the `store`, `api` and `worker` roles
- A public HTTPS Application Load Balancer for the API and an internal HTTPS Application Load
  Balancer for the store server
- An RDS PostgreSQL instance in private subnets with encryption at rest, automated backups and
  an RDS-managed master password in Secrets Manager
- Security groups that allow only the needed paths between the load balancers, services and
  database
- CloudWatch log groups with configurable retention
- Secrets Manager references for the API token, store token and `DATABASE_URL`

No secret value is set in module variables, defaults or outputs. The module looks up secret
names and passes their ARNs to ECS through the task definition `secrets` block; the values are
resolved by the ECS agent at task start. The RDS master password is generated and stored by RDS
in Secrets Manager.

Full input and output reference, architecture notes and examples are in the
[module README](../infra/terraform/README.md).

## Examples

- [`infra/terraform/examples/minimal`](../infra/terraform/examples/minimal): one task per role,
  a single NAT gateway, single-AZ RDS `db.t4g.micro`, 7-day backups and 30-day log retention.
- [`infra/terraform/examples/ha`](../infra/terraform/examples/ha): two API tasks, two store tasks,
  three worker tasks, one NAT gateway per availability zone across three zones, Multi-AZ RDS
  `db.r6g.large` with 14-day backups, deletion protection, final snapshots, 90-day log
  retention, load balancer deletion protection, Performance Insights and Container Insights.

Both examples include a `plan.tftest.hcl` file that runs `terraform test` with
`mock_provider "aws" {}` and `command = plan`. CI runs `terraform fmt -check -recursive`,
`terraform validate`, TFLint with the AWS ruleset, and both example plan tests in
`.github/workflows/terraform.yml`.

## PostgreSQL stores

The task definitions provide `DATABASE_URL` to every role from Secrets Manager, and the RDS
security group only accepts PostgreSQL connections from the task security groups. Images that
include the PostgreSQL stores (see `examples/service` for `PostgresTransferStore` and
`PostgresIndexerCursorStore`) can therefore let several worker tasks coordinate through RDS.

The currently published `ghcr.io/asctp/parabola` CLI image uses file-backed stores and the HTTP
store server as the single store authority: the store service stays authoritative and workers
share it over the internal load balancer. Build an image from the reference service stores if
you need database-level coordination across workers; no module change is required because the
`DATABASE_URL` secret is already wired in.

## Test-account apply and testnet transfer runbook

This is the procedure to verify a deployment in an AWS test account against testnet. It has not
been executed by the module's authors in CI; CI validates and plans against a mocked provider.

1. **Prerequisites**: Terraform 1.7 or newer, AWS credentials for the test account, an ACM
   certificate in the target region that covers the ALB DNS names (or custom hostnames mapped to
   them), and a VPC with at least two public and two private subnets (three of each for the HA
   example). Private subnets need outbound internet access; the examples create NAT gateways.

2. **Create the secrets** in Secrets Manager (values never go into Terraform variables):

   ```bash
   AWS_REGION=us-east-1
   API_TOKEN=$(openssl rand -hex 24)
   STORE_TOKEN=$(openssl rand -hex 24)
   aws secretsmanager create-secret --region "$AWS_REGION" \
     --name parabola/api-token --secret-string "$API_TOKEN"
   aws secretsmanager create-secret --region "$AWS_REGION" \
     --name parabola/store-token --secret-string "$STORE_TOKEN"
   aws secretsmanager create-secret --region "$AWS_REGION" \
     --name parabola/database-url --secret-string "postgres://placeholder"
   ```

   Use `parabola token generate` instead of `openssl rand` if you prefer the CLI's generator.
   Keep the token values in your shell or password manager for the transfer step.

3. **Apply an example** from `infra/terraform/examples/minimal` or `examples/ha`:

   ```bash
   terraform init
   terraform apply \
     -var="certificate_arn=$(aws acm list-certificates --query 'CertificateSummaryList[0].CertificateArn' --output text)" \
     -var="network=testnet" \
     -var="arc_start_block=$(cast block-number --rpc-url "$ARC_RPC_URL")" \
     -var="stellar_start_ledger=<current Stellar testnet ledger>"
   ```

   Set `arc_start_block` and `stellar_start_ledger` to current values for a fresh deployment.
   Record the `api_endpoint`, `store_endpoint` and `database_host` outputs.

4. **Set the database connection string**. RDS created a managed master user secret named
   `rds!db-...` for the instance. Read the generated password from that secret with the AWS CLI
   or console (the module never outputs it), compose the URL, and update the `database-url`
   secret:

   ```bash
   DATABASE_URL="postgres://parabola:<master-password>@<database_host>:5432/parabola?sslmode=require"
   aws secretsmanager put-secret-value --region "$AWS_REGION" \
     --secret-id parabola/database-url --secret-string "$DATABASE_URL"
   aws ecs update-service --cluster "$(terraform output -raw ecs_cluster_name)" \
     --service parabola-minimal-api --force-new-deployment
   aws ecs update-service --cluster "$(terraform output -raw ecs_cluster_name)" \
     --service parabola-minimal-store --force-new-deployment
   aws ecs update-service --cluster "$(terraform output -raw ecs_cluster_name)" \
     --service parabola-minimal-worker --force-new-deployment
   ```

   For the HA example the names are prefixed `parabola-ha-` instead of `parabola-minimal-`.

5. **Check health** from a network that can reach the load balancers. The store load balancer is
   internal; use a VPN, bastion or temporary port forwarding from the VPC if needed.

   ```bash
   curl --fail --silent "https://<api-load-balancer-dns-name>/health"
   curl --fail --silent -H "Authorization: Bearer $STORE_TOKEN" \
     "https://<store-load-balancer-dns-name>/health"
   ```

6. **Complete a testnet transfer** and read it back:

   - Fund an Arc testnet account and a Stellar testnet account with a USDC trustline from
     [faucet.circle.com](https://faucet.circle.com).
   - From a checkout on a host that can reach the internal store endpoint (or through the API),
     run an Arc-to-Stellar testnet transfer with the durable runtime and `RemoteTransferStore`
     pointed at the store endpoint with `PARABOLA_STORE_TOKEN` set, as described in
     [`docs/container.md`](container.md#testnet-run).
   - Read the record back from the API with the API token:

     ```bash
     curl --fail --silent -H "Authorization: Bearer $API_TOKEN" \
       "https://<api-load-balancer-dns-name>/transfers"
     ```

     The record reaches the `minted` phase once the mint confirms and the worker indexes the
     events.

7. **Clean up**: examples with `deletion_protection = true` or `skip_final_snapshot = false`
   require setting `deletion_protection = false` (and optionally `skip_final_snapshot = true`)
   and applying before `terraform destroy`; remove the ALB and RDS deletion protection settings
   the HA example enables.

## Estimated monthly cost drivers

The module's [README cost table](../infra/terraform/README.md#cost-drivers) lists the drivers
and order-of-magnitude estimates for `us-east-1` on-demand pricing. The main levers are:

- **RDS PostgreSQL**: instance class, Multi-AZ (roughly doubles instance and storage), allocated
  and autoscaled storage, backup retention and snapshot storage.
- **ECS Fargate**: desired task counts per role and CPU/memory per task. Minimal is roughly
  $36/month of Fargate; HA is roughly $180/month of Fargate at list prices.
- **Load balancers**: two Application Load Balancers (~$16.43/month each before LCU charges).
- **NAT Gateway**: ~$32.85/month per gateway plus data processing; one in minimal, three in HA.
- **CloudWatch Logs**: ingestion volume and retention days (30 vs 90 in the examples).
- **Secrets Manager**: $0.40 per secret per month for the three default secret references.
- **Optional extras**: Container Insights, Performance Insights, customer-managed KMS keys and
  public IPv4 addresses when enabled.

## CI validation

`.github/workflows/terraform.yml` checks formatting, initializes the module with
`-backend=false`, runs `terraform validate`, runs `tflint --recursive` with the AWS ruleset,
and runs `terraform validate` plus `terraform test` in both examples. The example tests use
`mock_provider "aws" {}` with `command = plan`, so they exercise planning for the minimal and
high availability configurations without AWS credentials or real infrastructure.
