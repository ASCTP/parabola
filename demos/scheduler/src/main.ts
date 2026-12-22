import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  type ArcSigner,
  arcMainnetChain,
  arcTestnetChain,
  type StellarSigner,
  type TransferParams,
} from "@asctp/parabola";
import { FileTransferStore } from "@asctp/parabola/execution";
import { createSettlementRuntime } from "@asctp/parabola/runtime";
import { Keypair } from "@stellar/stellar-sdk";
import { createWalletClient, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createScheduler } from "./scheduler.js";
import { createSchedulerServer } from "./server.js";
import { FileScheduleStore } from "./store.js";
import type { Run, Schedule } from "./types.js";

const TICK_MS = 15_000;

function required(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Set ${name}`);
  }
  return value;
}

const directory = process.env.SCHEDULER_DATA_DIR ?? ".scheduler";
const token = required("SCHEDULER_TOKEN");
const account = privateKeyToAccount(required("ARC_PRIVATE_KEY") as Hex);
const keypair = Keypair.fromSecret(required("STELLAR_SECRET_KEY"));

const store = new FileScheduleStore(directory);
const runtime = createSettlementRuntime(
  new FileTransferStore(join(directory, "transfers")),
);

function paramsFor(schedule: Schedule): TransferParams {
  const { amount, recipient, speed, network } = schedule;
  const arc: ArcSigner = {
    walletClient: createWalletClient({
      account,
      chain: network === "mainnet" ? arcMainnetChain : arcTestnetChain,
      transport: http(),
    }),
  };
  const stellar: StellarSigner = { publicKey: keypair.publicKey(), keypair };
  const common = { amount, recipient, speed, network };
  return schedule.from === "arc"
    ? {
        ...common,
        from: "arc",
        to: "stellar",
        signer: arc,
        options: { destinationSigner: stellar },
      }
    : {
        ...common,
        from: "stellar",
        to: "arc",
        signer: stellar,
        options: { destinationSigner: arc },
      };
}

const scheduler = createScheduler({
  store,
  async execute(schedule: Schedule, run: Run) {
    await runtime.execute(paramsFor(schedule), { idempotencyKey: run.key });
  },
});

const server = createSchedulerServer({
  store,
  token,
  page: await readFile(
    new URL("../public/index.html", import.meta.url),
    "utf8",
  ),
});
const port = Number(process.env.PORT ?? 8790);
server.listen(port, "127.0.0.1", () => {
  console.log(`Scheduler on http://127.0.0.1:${port}`);
});

let timer: NodeJS.Timeout;
async function loop(): Promise<void> {
  try {
    await scheduler.tick();
  } catch (error) {
    console.error(error);
  }
  timer = setTimeout(loop, TICK_MS);
}
void loop();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    // A transfer in flight is picked up again, under the same key, on restart.
    clearTimeout(timer);
    server.close();
    process.exit(0);
  });
}
