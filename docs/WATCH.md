# Interactive Terminal Dashboard (`parabola watch`)

`parabola watch` provides a live, zero-dependency terminal view of recent transfers, per-phase counts, and indexer stream lag.

## Usage

```bash
# Start live terminal dashboard (refreshes every 2s)
parabola watch --store-dir .parabola/transfers

# Custom refresh interval and opt-in reconcile action
parabola watch --store-dir .parabola/transfers --interval 1000 --allow-reconcile

# Print a single JSON snapshot for scripting
parabola watch --store-dir .parabola/transfers --json
```

When `stdout` is not a TTY (for example, when piped or redirected), `parabola watch` automatically falls back to printing a single plain table without ANSI escape codes and exits with code `0`.

## Keybindings (Interactive TTY Mode)

| Key | Action |
| --- | --- |
| `j` / `↓` | Move selection down |
| `k` / `↑` | Move selection up |
| `Enter` | Toggle the full transfer detail pane and timeline |
| `Esc` | Close the detail pane |
| `r` | Trigger `reconcile` on the selected transfer (requires `--allow-reconcile`) |
| `q` / `Ctrl+C` | Exit and restore the terminal screen buffer |
