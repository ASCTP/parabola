# Parabola Helm chart

Deploys the Parabola API, indexer worker, and store server to Kubernetes.

## Components

- `api`: `parabola serve`, with a Service, optional Ingress, `/health` liveness and readiness probes, resources, and a PodDisruptionBudget.
- `worker`: `parabola sync --watch`, with process liveness and readiness probes, resources, and a PodDisruptionBudget.
- `storeServer`: `parabola store`, rendered for the `file` and `postgres` store modes, with a Service, optional Ingress, `/health` liveness and readiness probes, a `/health` startup probe, resources, and a PodDisruptionBudget.
- One ServiceAccount for all pods, with no default token mount.

## Store modes

Exactly one mode must be enabled:

| Mode | Values | Behavior |
| --- | --- | --- |
| File | `store.file.enabled: true` | Creates a PersistentVolumeClaim (or uses `store.file.existingClaim`) mounted by the roles at `store.file.mountPath`. |
| PostgreSQL | `store.postgres.enabled: true` | Reads `PARABOLA_DATABASE_URL` from the Secret named by `store.postgres.existingSecret` at key `store.postgres.urlKey`. No PersistentVolumeClaim is created. The deployed image must provide the PostgreSQL store adapter; the bundled CLI currently ships file and remote stores. |
| Remote | `store.remote.enabled: true` | The API and worker connect to `store.remote.url` with `PARABOLA_STORE_TOKEN` read from the Secret named by `store.remote.existingSecret` at key `store.remote.tokenKey`. The in-cluster store server is not rendered. |

Enabling zero modes or more than one mode fails template rendering. The chart
also fails when a selected mode is missing its Secret reference.

## Secrets

No secret value can be supplied inline in values. `values.yaml` has no fields
for tokens, passwords, private keys, or signer keys, and `values.schema.json`
rejects unknown properties. Credentials are only accepted as references to
existing Kubernetes Secrets:

```yaml
api:
  auth:
    existingSecret: parabola-api-token
    tokenKey: token
storeServer:
  auth:
    existingSecret: parabola-store-token
    tokenKey: token
store:
  postgres:
    enabled: true
    existingSecret: parabola-postgres
    urlKey: database-url
```

Create the Secrets out of band, for example:

```bash
kubectl create secret generic parabola-api-token --from-literal=token="$PARABOLA_API_TOKEN"
kubectl create secret generic parabola-store-token --from-literal=token="$PARABOLA_STORE_TOKEN"
```

## Probes and routing

- API: liveness and readiness probes call `GET /health` on the API port (default `8787`).
- Store server: startup, liveness, and readiness probes call `GET /health` on the store port (default `8788`).
- Worker: liveness and readiness probes check that PID 1 is alive.
- Services and optional Ingresses are provided for the API and store server roles. The worker has no Service or Ingress.

## Install

```bash
helm upgrade --install parabola deploy/helm/parabola \
  --namespace parabola --create-namespace \
  -f deploy/helm/parabola/ci/values-file.yaml
```

Use `ci/values-postgres.yaml` or `ci/values-remote.yaml` for the other store
modes as starting points. `ci/values-kind.yaml` is used by the kind integration
test in `.github/workflows/helm.yml`.

## Values

See `values.yaml` for the full set of values and `values.schema.json` for the
accepted shape. Resource requests and limits, probes, Service and Ingress
settings, pod disruption budgets, node selectors, tolerations, affinity, and
pod annotations or labels are configurable per role.

## Tests

```bash
pnpm test:helm
pnpm vitest run tests/helm-chart.test.ts
```

`pnpm test:helm` requires the `helm` binary on `PATH` (or `HELM_BIN` set to its
path). It runs `helm lint` and `helm template` for every fixture in `ci/` and
checks that invalid values fail. The kind test in CI builds the repository
`Dockerfile`, loads the image into a kind cluster, installs the chart, and waits
for the API, worker, and store server pods to become Ready.
