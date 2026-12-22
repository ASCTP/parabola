# Container image

One image runs every role. Its entry point is the `parabola` CLI:

```bash
docker run --rm ghcr.io/asctp/parabola:latest help
docker run --read-only -v parabola-data:/data -p 127.0.0.1:8787:8787 \
  -e PARABOLA_API_TOKEN ghcr.io/asctp/parabola:latest serve --host 0.0.0.0
```

Images are published when a release is tagged. To build one from a checkout, run `docker build -t ghcr.io/asctp/parabola:latest .`.

## Layout

| Item | Value |
| --- | --- |
| User | `1000:1000`, not root |
| Data | `/data`, the working directory and the only path written to |
| Default stores | `/data/.parabola/transfers` and `/data/.parabola/cursors` |
| Ports | `8787` for `serve`, `8788` for `store` |

`serve` and `store` listen on `127.0.0.1` unless told otherwise, so pass `--host 0.0.0.0` to reach them from outside the container. Set a token whenever you do: without one the routes are open. TLS belongs to your ingress.

A host directory mounted on `/data` must be writable by user 1000.

## Health check

The health check reads the command the container runs. For `serve` and `store` it calls `GET /health` on the configured host and port. Every other command reports healthy while it runs, so it says nothing about whether the indexer worker's cycles succeed: watch the worker's output for that.

Podman only stores the health check in Docker format: build with `podman build --format docker`.

## Compose

`compose.yaml` starts a store server, an API and one indexer worker over a shared volume. The file stores coordinate one host, so keep all three on the same machine.

| Variable | Meaning |
| --- | --- |
| `PARABOLA_API_TOKEN` | Required. Bearer token for the API |
| `PARABOLA_STORE_TOKEN` | Required. Bearer token for the store server |
| `PARABOLA_ARC_START_BLOCK` | Required. Arc block the worker starts from |
| `PARABOLA_STELLAR_START_LEDGER` | Required. Stellar ledger the worker starts from |
| `PARABOLA_NETWORK` | `testnet` (default) or `mainnet` |
| `PARABOLA_IMAGE` | Image to run instead of the published one |

The start values only apply to a new volume. After that the worker resumes from its cursors.

## Testnet run

This run moves testnet USDC and records it in the running deployment.

1. Fund an Arc testnet account and a Stellar testnet account with a USDC trustline from [faucet.circle.com](https://faucet.circle.com). Put their keys in `.env` as `.env.example` shows.
2. Note the current Arc block and Stellar ledger, then start the deployment:

   ```bash
   export PARABOLA_API_TOKEN=$(openssl rand -hex 24)
   export PARABOLA_STORE_TOKEN=$(openssl rand -hex 24)
   export PARABOLA_ARC_START_BLOCK=<current Arc testnet block>
   export PARABOLA_STELLAR_START_LEDGER=<current Stellar testnet ledger>
   docker compose up --build --wait
   ```

3. From a checkout on the host, run a transfer through the durable runtime against the store server, using `RemoteTransferStore` with `http://127.0.0.1:8788` and the store token, as in [Durable execution and indexing](../README.md#durable-execution-and-indexing).
4. Read the record back from the API:

   ```bash
   curl -H "Authorization: Bearer $PARABOLA_API_TOKEN" http://127.0.0.1:8787/transfers
   ```

   The record reaches the `minted` phase once the mint confirms.
5. `docker compose down --volumes` removes the deployment and its data.

## AWS deployment

`infra/terraform` contains a Terraform module that runs the same image on AWS with ECS Fargate services for the store, API and indexer worker roles behind load balancers, an encrypted RDS PostgreSQL instance with backups, least-privilege security groups, CloudWatch log groups and Secrets Manager references. See [Terraform module](../infra/terraform/README.md) and [Terraform deployment guide](terraform.md) for inputs, outputs, the testnet runbook and estimated monthly cost drivers.

## Release

`.github/workflows/image.yml` builds the image, runs each role, starts the compose file and fails on any high or critical finding. Exceptions go in `.trivyignore` with the reason. On a version tag it publishes amd64 and arm64 images to `ghcr.io/asctp/parabola`, tagged `X.Y.Z` and `X.Y`, with an SBOM and provenance attestation.
