# Scheduler demo

Recurring USDC transfers between Arc and Stellar, for subscriptions, treasury rebalancing and
regular settlements. Each occurrence is one durable transfer with the idempotency key
`<schedule id>:<occurrence time>`, so a restart or a second scheduler cannot send it twice.

**This moves real money on mainnet.** Start on testnet, with keys that hold only what you are
willing to send.

## Run it

```bash
pnpm install && pnpm build && pnpm --filter scheduler-demo build
export SCHEDULER_TOKEN=$(openssl rand -hex 24)
export ARC_PRIVATE_KEY=0x...        # signs on Arc
export STELLAR_SECRET_KEY=S...      # signs on Stellar
pnpm --filter scheduler-demo start
```

Open `http://127.0.0.1:8790` and enter the token. It listens on localhost only. Data is kept in
`demos/scheduler/.scheduler` (change it with `SCHEDULER_DATA_DIR`, and the port with `PORT`).

## Schedules

| Field | Meaning |
| --- | --- |
| `cron` | Five fields: minute, hour, day, month, weekday. Numbers, `*`, lists, ranges and steps |
| `timeZone` | IANA name, such as `Europe/Lisbon` |
| `missed` | `skip`, or `run-once` to send one catch-up for everything missed |
| `limits.perDay` | Most this schedule may send over any 24 hours |
| `limits.total` | Most this schedule may ever send |

A schedule cannot be edited, because the amount and recipient are part of each transfer's
identity. Pause it and create another. Occurrences that pass while paused are not caught up.

Daylight saving: a time the clocks skip runs once, later by the length of the gap. A time that
happens twice runs once, the first time.

An occurrence is late, and subject to `missed`, when it is more than two minutes old.

## Safety

- **No duplicates.** An occurrence is recorded once, and its transfer goes through
  `runtime.execute` under the same key every time.
- **Limits** are checked before the transfer is created. Failed runs still count against them.
- **Kill switch.** The button, or a file named `kill-switch` in the data directory, stops new
  transfers. It cannot recall one already submitted. A run recorded before the switch was
  engaged, but not yet sent, is sent when it is released.
- **After a crash** unfinished runs are retried after five minutes. A transfer that burned but
  did not mint is resumed. One that stopped while burning, before the burn hash was saved, stays
  `claimed`: check the source chain and use `parabola reconcile` with
  `--store-dir .scheduler/transfers`.
- A `failed` run is not retried. Read its detail and the transfer record.

## API

Every `/api` route needs `Authorization: Bearer <token>`.

| Route | Purpose |
| --- | --- |
| `GET /api/schedules` | Schedules, their next occurrence, and the kill switch |
| `POST /api/schedules` | Create one |
| `GET /api/schedules/:id` | A schedule and its history |
| `POST /api/schedules/:id/pause`, `.../resume` | Pause or resume |
| `POST /api/kill-switch` | `{"engaged": true}` or `false` |

The store is file based, so run all schedulers for one data directory on one host.

The tests are in `tests/demos/scheduler` and run with `pnpm test`.
