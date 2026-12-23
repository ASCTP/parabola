// Health check for the container image. The image runs any CLI command, so the
// check reads the command from PID 1: server roles are probed over HTTP and
// every other command reports healthy while it runs.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const DEFAULT_PORTS = { serve: 8787, store: 8788 };

function flag(argv, name) {
  let value;
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === `--${name}`) {
      value = argv[index + 1];
    } else if (argv[index].startsWith(`--${name}=`)) {
      value = argv[index].slice(name.length + 3);
    }
  }
  return value;
}

/** The URL to probe for a `parabola` command line, or undefined for none. */
export function healthUrl(argv) {
  // With an init process, PID 1 is the init followed by the whole command.
  const bin = argv.findIndex((arg) => /(^|\/)parabola$/.test(arg));
  const [command, ...rest] = argv.slice(bin + 1);
  if (!Object.hasOwn(DEFAULT_PORTS, command ?? "")) {
    return undefined;
  }
  const port = flag(rest, "port") ?? DEFAULT_PORTS[command];
  let host = flag(rest, "host") ?? "127.0.0.1";
  if (host === "0.0.0.0") {
    host = "127.0.0.1";
  } else if (host === "::") {
    host = "::1";
  }
  return `http://${host.includes(":") ? `[${host}]` : host}:${port}/health`;
}

async function main() {
  const argv = readFileSync("/proc/1/cmdline", "utf8").split("\0");
  const url = healthUrl(argv.filter(Boolean));
  if (url === undefined) {
    return;
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(4_000) });
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
