# CLI Configuration Files & Named Profiles

Parabola CLI commands support JSON configuration files (`parabola.config.json` or `.parabolarc.json` auto-discovered in the current directory, or explicitly passed via `--config <path>`) with named profiles (`--profile <name>` or `PARABOLA_PROFILE`).

## Precedence

Values resolve in order from lowest to highest precedence:

1. Built-in defaults
2. Config file root fields
3. Selected profile under `profiles.<name>`
4. Environment variables (`PARABOLA_API_TOKEN`, `PARABOLA_STORE_TOKEN`, `PARABOLA_PROFILE`)
5. Explicit CLI flags

## Secret Handling & `${ENV_VAR}` Expansion

- Any string value may reference environment variables using `${ENV_VAR}` syntax.
- Secret fields (`api.token`, `store.token`) **must** use `${ENV_VAR}` references; literal plaintext values are rejected with a `ConfigValidationError`.

## Example `parabola.config.json`

```json
{
  "network": "testnet",
  "store": {
    "dir": ".parabola/transfers",
    "cursorDir": ".parabola/cursors",
    "token": "${PARABOLA_STORE_TOKEN}"
  },
  "api": {
    "host": "127.0.0.1",
    "port": 8787,
    "token": "${PARABOLA_API_TOKEN}"
  },
  "profiles": {
    "production": {
      "network": "mainnet",
      "api": { "port": 8443 },
      "sync": { "arcConfirmations": 16 }
    }
  }
}
```

## Inspecting Resolved Configuration

```bash
parabola config show --profile production
parabola config show --config ./parabola.config.json --profile production --json
```

Secrets are masked (`***`) and every field's source (`default`, `config`, `profile:<name>`, `env`) is reported.
