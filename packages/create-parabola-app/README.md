# create-parabola-app

Scaffold a working Parabola project from a template.

## Usage

```bash
npx create-parabola-app my-app
```

Interactive mode prompts for the template, store, and network. Non-interactive mode passes each choice as a flag:

```bash
npx create-parabola-app my-app --template backend --store file --network testnet
```

### Options

| Option | Values | Default |
| --- | --- | --- |
| `--template` | `backend`, `next`, `worker` | `backend` |
| `--store` | `file`, `postgres` | `file` |
| `--network` | `testnet`, `mainnet` | `testnet` |
| `--dir` | path | positional directory or `parabola-app` |
| `--yes`, `-y` | accept defaults for omitted flags | off |
| `--force`, `-f` | write into a non-empty directory | off |
| `--help`, `-h` | show help | off |

## Templates

- **backend** — durable runtime, indexer worker, authenticated operations API, signed webhook receiver, and a transfer script.
- **next** — Next.js app with React hooks and wallet connections for Arc and Stellar.
- **worker** — indexer-only worker for Arc and Stellar events.

Each generated project includes a `parabola.config.ts` configuration file, `.env.example` with empty placeholders only, a `Dockerfile`, scripts, tests, and a README. Projects default to `testnet` and contain no secrets.
