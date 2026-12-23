import { randomUUID } from "node:crypto";
import { readdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  rpc,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { createPublicClient, erc20Abi, http, webSocket, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { DEFAULT_MIN_TOKEN_LENGTH } from "./auth.js";
import { MISSING_TRUSTLINE_MESSAGE } from "./chains/stellar.js";
import {
  ARC_DOMAIN,
  arcConfig,
  STELLAR_DOMAIN,
  stellarConfig,
} from "./constants.js";
import { RemoteTransferStore } from "./execution/remote-store.js";
import {
  defaultRegistryForKind,
  transferSchemaRegistry,
  UnsupportedSchemaVersionError,
  type VersionedRecordKind,
} from "./execution/schema-version.js";
import { irisBaseUrl } from "./iris/poll.js";
import { assertIrisFeesResponse } from "./iris/schema.js";
import { RemoteStoreError } from "./store-http.js";
import type { Network } from "./types.js";
import { formatUsdcAmount, parseUsdcAmount } from "./utils/encoding.js";

const ARC_NATIVE_DECIMALS = 18;
const XLM_DECIMALS = 7;
const TIMED_OUT = "timed out";

export type DoctorStatus = "pass" | "warn" | "fail";

interface Outcome {
  status: DoctorStatus;
  message: string;
  hint?: string;
}

export interface DoctorCheckResult extends Outcome {
  name: string;
  durationMs: number;
}

export interface DoctorReport {
  /** False when at least one check failed. Warnings do not change it. */
  ok: boolean;
  network: Network;
  checks: DoctorCheckResult[];
}

export interface DoctorOptions {
  network: Network;
  storeDir: string;
  cursorDir: string;
  inboxDir: string;
  webhookDir?: string;
  storeUrl?: string;
  storeToken?: string;
  apiToken?: string;
  arcRpcUrl?: string;
  arcWsUrl?: string;
  stellarRpcUrl?: string;
  host: string;
  apiPort: number;
  /** Omitted when this host uses a remote store and runs no store server. */
  storePort?: number;
  arcPrivateKey?: string;
  stellarSecretKey?: string;
  minUsdc: string;
  minXlm: string;
  timeoutMs: number;
}

const pass = (message: string): Outcome => ({ status: "pass", message });
const warn = (message: string, hint: string): Outcome => ({
  status: "warn",
  message,
  hint,
});
const fail = (message: string, hint: string): Outcome => ({
  status: "fail",
  message,
  hint,
});

// System, undici, and TLS codes only: a JSON-RPC body can put any string in `code`.
const SYSTEM_CODE =
  /^(E[A-Z_]{2,15}|(ERR|UND_ERR|CERT|DEPTH|SELF|UNABLE)_[A-Z_]{2,50})$/;

/**
 * Upstream and parser messages can echo request URLs, provider API keys, or the
 * key being parsed, so a failure is reported by its code or status only.
 */
function reasonFor(error: unknown): string {
  const chain: Array<Record<string, unknown>> = [];
  let current = error;
  while (typeof current === "object" && current !== null && chain.length < 8) {
    const entry = current as Record<string, unknown>;
    chain.push(entry);
    // A WebSocket failure is an event that carries its error in `error`.
    current = entry.cause ?? entry.error;
  }
  for (const entry of chain) {
    const response = entry.response as { status?: unknown } | undefined;
    const status = entry.status ?? response?.status;
    if (typeof status === "number") {
      return `HTTP ${status}`;
    }
    if (
      /^(TimeoutError|AbortError)$/.test(String(entry.name)) ||
      /^timeout of \d+ms exceeded$/.test(String(entry.message))
    ) {
      return TIMED_OUT;
    }
  }
  // After the status, which the Stellar SDK pairs with a generic ERR_BAD_RESPONSE.
  for (const { code } of chain) {
    if (typeof code === "string" && SYSTEM_CODE.test(code)) {
      return code;
    }
  }
  const rpcCode = chain.find((entry) => typeof entry.code === "number")?.code;
  if (rpcCode !== undefined) {
    return `JSON-RPC error ${rpcCode}`;
  }
  return chain.some(
    (entry) => entry.message === "fetch failed" || entry.type === "error",
  )
    ? "could not connect"
    : "unexpected response";
}

/** Hosts only: RPC providers commonly put the API key in the path or query. */
function hostOf(url: string): string {
  return new URL(url).host;
}

async function runCheck(
  name: string,
  timeoutMs: number,
  subject: string,
  hint: string,
  check: (signal: AbortSignal) => Promise<Outcome>,
): Promise<DoctorCheckResult> {
  const startedAt = Date.now();
  const controller = new AbortController();
  const timedOut = fail(
    `${subject} timed out after ${timeoutMs}ms`,
    `${hint}, or raise --timeout`,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<Outcome>((settle) => {
    timer = setTimeout(() => {
      controller.abort();
      settle(timedOut);
    }, timeoutMs);
  });
  let outcome: Outcome;
  try {
    outcome = await Promise.race([check(controller.signal), deadline]);
  } catch (error) {
    const reason = reasonFor(error);
    outcome =
      reason === TIMED_OUT
        ? timedOut
        : fail(`${subject} failed: ${reason}`, hint);
  } finally {
    clearTimeout(timer);
  }
  return { name, ...outcome, durationMs: Date.now() - startedAt };
}

function notChecked(name: string, dependency: string): DoctorCheckResult {
  return {
    name,
    ...warn(
      `not checked because ${dependency} failed`,
      `Resolve ${dependency}, then run doctor again`,
    ),
    durationMs: 0,
  };
}

function urlProblem(
  setting: string,
  value: string | undefined,
  protocols: string[],
): Outcome | undefined {
  if (
    value === undefined ||
    (URL.canParse(value) && protocols.includes(new URL(value).protocol))
  ) {
    return undefined;
  }
  const accepted = protocols.map((protocol) => `${protocol}//`).join(" or ");
  return fail(
    `${setting} is not a valid ${accepted} URL`,
    `Set ${setting} to a full ${accepted} URL, or unset it to use the default`,
  );
}

/** The Stellar SDK refuses plain http endpoints and cannot send URL credentials. */
function stellarUrlProblem(url: string | undefined): Outcome | undefined {
  const problem = urlProblem("STELLAR_RPC_URL", url, ["https:"]);
  if (problem || url === undefined) {
    return problem;
  }
  const { username, password } = new URL(url);
  return username || password
    ? fail(
        "STELLAR_RPC_URL contains credentials, which the Stellar SDK cannot send",
        "Use an endpoint that takes its API key in the path or query",
      )
    : undefined;
}

function tokenProblem(
  setting: string,
  token: string | undefined,
): Outcome | undefined {
  if (token === undefined || token.length >= DEFAULT_MIN_TOKEN_LENGTH) {
    return undefined;
  }
  return fail(
    `${setting} is shorter than ${DEFAULT_MIN_TOKEN_LENGTH} characters, so the server refuses to start`,
    `Set ${setting} to the output of: parabola token generate`,
  );
}

function storeUrlProblem(options: DoctorOptions): Outcome | undefined {
  if (options.storeUrl === undefined) {
    return undefined;
  }
  try {
    new RemoteTransferStore({ url: options.storeUrl });
    return undefined;
  } catch {
    return fail(
      "PARABOLA_STORE_URL is not a usable store server URL",
      "Set PARABOLA_STORE_URL to an http:// or https:// URL without credentials, query, or fragment",
    );
  }
}

function findConfigProblems(options: DoctorOptions) {
  return {
    store: storeUrlProblem(options),
    storeToken: tokenProblem("PARABOLA_STORE_TOKEN", options.storeToken),
    apiToken: tokenProblem("PARABOLA_API_TOKEN", options.apiToken),
    arc: urlProblem("ARC_RPC_URL", options.arcRpcUrl, ["http:", "https:"]),
    arcWs: urlProblem("--arc-ws-url", options.arcWsUrl, ["ws:", "wss:"]),
    stellar: stellarUrlProblem(options.stellarRpcUrl),
    ports:
      options.apiPort !== 0 && options.apiPort === options.storePort
        ? fail(
            `the API and store server are both set to port ${options.apiPort}`,
            "Give --api-port and --store-port different values",
          )
        : undefined,
  };
}

function summarizeConfig(
  options: DoctorOptions,
  found: ReturnType<typeof findConfigProblems>,
): DoctorCheckResult {
  const problems = Object.values(found).filter(
    (problem): problem is Outcome => problem !== undefined,
  );
  const mode = options.storeUrl === undefined ? "file" : "remote";
  const outcome =
    problems.length === 0
      ? pass(`configuration loads for ${options.network} with a ${mode} store`)
      : fail(
          problems.map((problem) => problem.message).join("; "),
          problems.map((problem) => problem.hint).join(". "),
        );
  return { name: "config", ...outcome, durationMs: 0 };
}

async function probeWritable(directory: string): Promise<void> {
  const probe = join(directory, `.parabola-doctor-${randomUUID()}.tmp`);
  await writeFile(probe, "probe", { flag: "wx" });
  await unlink(probe);
}

async function nearestExistingParent(directory: string): Promise<string> {
  const parent = dirname(resolve(directory));
  const exists = await stat(parent).then(
    () => true,
    () => false,
  );
  return exists || parent === dirname(parent)
    ? parent
    : nearestExistingParent(parent);
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
}

/** Reads records directly, because the file stores rewrite old records on read. */
async function findUnsupportedRecord(
  directory: string,
  names: string[],
  kind: VersionedRecordKind,
  signal: AbortSignal,
): Promise<Outcome | undefined> {
  const registry = defaultRegistryForKind(kind);
  const suffix = kind === "cursor" ? ".cursor.json" : ".json";
  for (const name of names.filter((entry) => entry.endsWith(suffix))) {
    signal.throwIfAborted();
    try {
      registry.readVersion(
        JSON.parse(await readFile(join(directory, name), "utf8")),
      );
    } catch (error) {
      if (isMissing(error)) {
        continue;
      }
      if (error instanceof UnsupportedSchemaVersionError) {
        return fail(
          `${directory} holds ${kind} schemaVersion ${error.foundVersion}, but this release supports up to ${error.maxSupportedVersion}`,
          "Upgrade @asctp/parabola to the release that wrote the store",
        );
      }
      return fail(
        `${join(directory, name)} is not a readable ${kind} record`,
        "Restore the file from a backup or move it out of the store directory",
      );
    }
  }
  return undefined;
}

async function checkStoreDirectory(
  directory: string,
  option: string,
  kind: VersionedRecordKind | undefined,
  signal: AbortSignal,
): Promise<Outcome> {
  let names: string[];
  try {
    names = await readdir(directory);
  } catch (error) {
    if (!isMissing(error)) {
      throw error;
    }
    await probeWritable(await nearestExistingParent(directory));
    return warn(
      `${directory} does not exist yet and will be created on the first write`,
      `If you expected existing records, point ${option} at their directory`,
    );
  }
  await probeWritable(directory);
  const unsupported =
    kind && (await findUnsupportedRecord(directory, names, kind, signal));
  return unsupported ?? pass(`${directory} is readable and writable`);
}

/** Claims and releases a lease on an unused key: a real write that leaves no transfer behind. */
async function checkRemoteStore(
  url: string,
  token: string | undefined,
  timeoutMs: number,
): Promise<Outcome> {
  const store = new RemoteTransferStore({ url, token, timeoutMs });
  const host = hostOf(url);
  try {
    const page = await store.query({}, { limit: 1 });
    for (const record of page.transfers) {
      transferSchemaRegistry.readVersion({ ...record });
    }
    const key = `parabola-doctor-${randomUUID()}`;
    const claim = await store.claim(key, key, timeoutMs);
    await store.release(key, key);
    if (claim.status === "claimed") {
      return pass(`store server ${host} is reachable and writable`);
    }
  } catch (error) {
    if (error instanceof UnsupportedSchemaVersionError) {
      return fail(
        `store server ${host} returns transfer schemaVersion ${error.foundVersion}, but this release supports up to ${error.maxSupportedVersion}`,
        "Upgrade @asctp/parabola on this host to match the store server",
      );
    }
    const status = error instanceof RemoteStoreError ? error.status : undefined;
    if (status === 401 || status === 429) {
      return fail(
        `store server ${host} rejected the bearer token (HTTP ${status})`,
        "Set PARABOLA_STORE_TOKEN to the token the store server was started with",
      );
    }
    if (status === 422) {
      return fail(
        `store server ${host} holds records with a schemaVersion it does not support`,
        "Upgrade the store server to the release that wrote the store",
      );
    }
    if (status !== undefined && status >= 500) {
      return fail(
        `store server ${host} answered HTTP ${status}`,
        "Check the store server logs and that its data directory is writable",
      );
    }
    // Reading a body of another shape throws here too, but without a cause.
    const isWrongShape = error instanceof TypeError && !error.cause;
    if (status === undefined && !isWrongShape) {
      throw error;
    }
  }
  return fail(
    `${host} does not answer like a Parabola store server`,
    "Point PARABOLA_STORE_URL at parabola store (default port 8788), not parabola serve",
  );
}

async function readArcChainId(url: string, timeoutMs: number): Promise<number> {
  const transportOptions = { retryCount: 0, timeout: timeoutMs };
  if (new URL(url).protocol.startsWith("http")) {
    const transport = http(url, transportOptions);
    return createPublicClient({ transport }).getChainId();
  }
  const transport = webSocket(url, { ...transportOptions, reconnect: false });
  const { request, value } = transport({});
  const socket = await value?.getRpcClient();
  try {
    return Number(await request({ method: "eth_chainId" }));
  } finally {
    socket?.close();
  }
}

async function checkArcRpc(
  url: string,
  network: Network,
  timeoutMs: number,
): Promise<Outcome> {
  const expected = arcConfig(network).chainId;
  const chainId = await readArcChainId(url, timeoutMs);
  return chainId === expected
    ? pass(`${hostOf(url)} reports chain id ${chainId}`)
    : fail(
        `${hostOf(url)} reports chain id ${chainId}, expected ${expected} for Arc ${network}`,
        `Use an Arc ${network} endpoint, or change --network`,
      );
}

async function checkStellarRpc(
  url: string,
  network: Network,
  timeoutMs: number,
): Promise<Outcome> {
  const server = new rpc.Server(url, { timeout: timeoutMs });
  const { passphrase } = await server.getNetwork();
  return passphrase === stellarConfig(network).networkPassphrase
    ? pass(`${hostOf(url)} reports the ${network} network passphrase`)
    : fail(
        `${hostOf(url)} does not report the ${network} network passphrase`,
        `Use a Stellar ${network} endpoint, or change --network`,
      );
}

async function checkIris(
  network: Network,
  signal: AbortSignal,
): Promise<Outcome> {
  const base = irisBaseUrl(network === "testnet");
  const response = await fetch(
    `${base}burn/USDC/fees/${ARC_DOMAIN}/${STELLAR_DOMAIN}`,
    { signal },
  );
  const body = await response.text();
  if (!response.ok) {
    return fail(
      `${hostOf(base)} answered HTTP ${response.status}`,
      "Retry shortly; if it persists, check Circle's service status",
    );
  }
  // A proxy or captive portal can answer 200 with something that is not Iris.
  assertIrisFeesResponse(JSON.parse(body));
  return pass(`${hostOf(base)} is reachable`);
}

async function checkPort(host: string, port: number): Promise<Outcome> {
  await new Promise<void>((settle, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen({ host, port, exclusive: true }, () => {
      server.close(() => settle());
    });
  });
  return pass(`${host}:${port} is free`);
}

function fundingOutcome(
  account: string,
  balances: Array<{
    asset: string;
    raw: bigint;
    decimals: number;
    min: string;
  }>,
  hint: string,
): Outcome {
  const short = balances.filter(
    ({ raw, decimals, min }) => raw < parseUsdcAmount(min, decimals),
  );
  const describe = ({ asset, raw, decimals }: (typeof balances)[number]) =>
    `${formatUsdcAmount(raw, decimals)} ${asset}`;
  return short.length === 0
    ? pass(`${account} holds ${balances.map(describe).join(" and ")}`)
    : fail(
        `${account} holds ${short
          .map((entry) => `${describe(entry)} (minimum ${entry.min})`)
          .join(" and ")}`,
        hint,
      );
}

async function checkArcSigner(
  address: Hex,
  url: string,
  options: DoctorOptions,
): Promise<Outcome> {
  const client = createPublicClient({
    transport: http(url, { retryCount: 0, timeout: options.timeoutMs }),
  });
  const arc = arcConfig(options.network);
  const [native, usdc] = await Promise.all([
    client.getBalance({ address }),
    client.readContract({
      address: arc.usdc,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [address],
    }),
  ]);
  const account = `Arc account ${address}`;
  if (native === 0n) {
    return fail(
      `${account} is unfunded on ${options.network}, so it cannot pay for gas`,
      "Send USDC to it, which is also the gas asset on Arc",
    );
  }
  const min = options.minUsdc;
  return fundingOutcome(
    account,
    [
      {
        asset: "USDC for gas",
        raw: native,
        decimals: ARC_NATIVE_DECIMALS,
        min,
      },
      { asset: "USDC", raw: usdc, decimals: arc.usdcDecimals, min },
    ],
    "Send USDC to it, which is also the gas asset on Arc, or lower --min-usdc",
  );
}

async function checkStellarSigner(
  keypair: Keypair,
  url: string,
  options: DoctorOptions,
): Promise<Outcome> {
  const stellar = stellarConfig(options.network);
  const server = new rpc.Server(url, { timeout: options.timeoutMs });
  const address = keypair.publicKey();
  const account = `Stellar account ${address}`;

  // getAccount() reports every RPC failure as a missing account.
  const { entries } = await server.getLedgerEntries(
    xdr.LedgerKey.account(
      new xdr.LedgerKeyAccount({ accountId: keypair.xdrPublicKey() }),
    ),
  );
  const entry = entries[0]?.val;
  if (entry?.type !== "account") {
    return fail(
      `${account} does not exist on ${options.network}`,
      "Create it by sending it at least the minimum XLM reserve",
    );
  }

  const simulation = await server.simulateTransaction(
    new TransactionBuilder(new Account(address, "0"), {
      fee: BASE_FEE,
      networkPassphrase: stellar.networkPassphrase,
    })
      .addOperation(
        new Contract(stellar.usdc).call(
          "balance",
          Address.fromString(address).toScVal(),
        ),
      )
      .setTimeout(30)
      .build(),
  );
  if (
    rpc.Api.isSimulationError(simulation) &&
    simulation.error.includes(MISSING_TRUSTLINE_MESSAGE)
  ) {
    return fail(
      `${account} has no USDC trustline`,
      "Submit a changeTrust operation for USDC from this account",
    );
  }
  if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result) {
    return fail(
      `${account} exists, but its USDC balance could not be read`,
      "Retry, or set STELLAR_RPC_URL to another Soroban RPC endpoint",
    );
  }
  return fundingOutcome(
    account,
    [
      {
        asset: "XLM",
        raw: entry.value.balance,
        decimals: XLM_DECIMALS,
        min: options.minXlm,
      },
      {
        asset: "USDC",
        raw: BigInt(scValToNative(simulation.result.retval)),
        decimals: stellar.usdcDecimals,
        min: options.minUsdc,
      },
    ],
    "Send the missing asset to it, or lower --min-xlm or --min-usdc",
  );
}

/** Runs `parse` without letting its error, which can quote the key, escape. */
function parseKey<T>(parse: () => T): T | undefined {
  try {
    return parse();
  } catch {
    return undefined;
  }
}

function parseArcKey(key: string): Hex | undefined {
  return /^0x[0-9a-fA-F]{64}$/.test(key)
    ? parseKey(() => privateKeyToAccount(key as Hex).address)
    : undefined;
}

export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const { network, timeoutMs } = options;
  const problems = findConfigProblems(options);
  const arcRpcUrl = options.arcRpcUrl ?? arcConfig(network).rpcUrl;
  const stellarRpcUrl =
    options.stellarRpcUrl ?? stellarConfig(network).sorobanRpcUrl;

  const directoryCheck = (
    name: string,
    directory: string,
    option: string,
    kind?: VersionedRecordKind,
  ): Promise<DoctorCheckResult> =>
    runCheck(
      `store:${name}`,
      timeoutMs,
      `using ${directory}`,
      `Give this user read and write access to it, or change ${option}`,
      (signal) => checkStoreDirectory(directory, option, kind, signal),
    );
  const storeChecks: Array<Promise<DoctorCheckResult>> = [];
  const { storeUrl, webhookDir } = options;
  if (storeUrl === undefined) {
    storeChecks.push(
      directoryCheck("transfers", options.storeDir, "--store-dir", "transfer"),
      directoryCheck("cursors", options.cursorDir, "--cursor-dir", "cursor"),
      directoryCheck("inbox", options.inboxDir, "--inbox-dir"),
    );
  } else if (problems.store) {
    storeChecks.push(Promise.resolve(notChecked("store", "config")));
  } else {
    storeChecks.push(
      runCheck(
        "store",
        timeoutMs,
        `request to store server ${hostOf(storeUrl)}`,
        "Check that the store server is running and that PARABOLA_STORE_URL points at it",
        () => checkRemoteStore(storeUrl, options.storeToken, timeoutMs),
      ),
    );
  }
  if (webhookDir !== undefined) {
    storeChecks.push(
      directoryCheck(
        "webhooks",
        webhookDir,
        "--webhook-dir",
        "webhookDelivery",
      ),
    );
  }

  const rpcCheck = (
    name: string,
    url: string,
    setting: string,
    problem: Outcome | undefined,
    check: typeof checkArcRpc,
  ): Promise<DoctorCheckResult> =>
    problem
      ? Promise.resolve(notChecked(name, "config"))
      : runCheck(
          name,
          timeoutMs,
          `request to ${hostOf(url)}`,
          `Check network access to it, or set ${setting} to another endpoint`,
          () => check(url, network, timeoutMs),
        );
  const arcRpc = rpcCheck(
    "rpc:arc",
    arcRpcUrl,
    "ARC_RPC_URL",
    problems.arc,
    checkArcRpc,
  );
  const stellarRpc = rpcCheck(
    "rpc:stellar",
    stellarRpcUrl,
    "STELLAR_RPC_URL",
    problems.stellar,
    checkStellarRpc,
  );

  const portCheck = (name: string, port: number): Promise<DoctorCheckResult> =>
    runCheck(
      `port:${name}`,
      timeoutMs,
      `binding ${options.host}:${port}`,
      `Stop the process using it (expected if this server already runs), or change --${name}-port or --host`,
      () => checkPort(options.host, port),
    );

  const signerCheck = async <T>(
    name: string,
    key: string,
    parse: (key: string) => T | undefined,
    formatHint: string,
    rpcResult: Promise<DoctorCheckResult>,
    check: (signer: T) => Promise<Outcome>,
  ): Promise<DoctorCheckResult> => {
    const signer = parse(key);
    if (signer === undefined) {
      const message = `${name} key does not parse`;
      const outcome = fail(message, formatHint);
      return { name: `signer:${name}`, ...outcome, durationMs: 0 };
    }
    const upstream = await rpcResult;
    return upstream.status === "pass"
      ? runCheck(
          `signer:${name}`,
          timeoutMs,
          `reading the ${name} signer's balances`,
          `Retry, or point rpc:${name} at another endpoint`,
          () => check(signer),
        )
      : notChecked(
          `signer:${name}`,
          upstream.status === "fail" ? upstream.name : "config",
        );
  };

  const { arcWsUrl, storePort, arcPrivateKey, stellarSecretKey } = options;
  const apiPort = portCheck("api", options.apiPort);
  const checks = await Promise.all([
    summarizeConfig(options, problems),
    ...storeChecks,
    arcRpc,
    ...(arcWsUrl === undefined
      ? []
      : [
          rpcCheck(
            "rpc:arc-ws",
            arcWsUrl,
            "--arc-ws-url",
            problems.arcWs,
            checkArcRpc,
          ),
        ]),
    stellarRpc,
    runCheck(
      "iris",
      timeoutMs,
      "request to Circle's Iris API",
      "Allow outbound https to it from this host",
      (signal) => checkIris(network, signal),
    ),
    apiPort,
    // After the API probe, so the two never contend for one port.
    ...(storePort === undefined
      ? []
      : [apiPort.then(() => portCheck("store", storePort))]),
    ...(arcPrivateKey
      ? [
          signerCheck(
            "arc",
            arcPrivateKey,
            parseArcKey,
            "Set ARC_PRIVATE_KEY to a 0x-prefixed 32-byte hex private key",
            arcRpc,
            (address) => checkArcSigner(address, arcRpcUrl, options),
          ),
        ]
      : []),
    ...(stellarSecretKey
      ? [
          signerCheck(
            "stellar",
            stellarSecretKey,
            (key) => parseKey(() => Keypair.fromSecret(key)),
            "Set STELLAR_SECRET_KEY to a Stellar secret key (S...)",
            stellarRpc,
            (keypair) => checkStellarSigner(keypair, stellarRpcUrl, options),
          ),
        ]
      : []),
  ]);
  return {
    ok: checks.every((check) => check.status !== "fail"),
    network,
    checks,
  };
}

export function formatDoctorTable(report: DoctorReport): string {
  const width = Math.max(...report.checks.map((check) => check.name.length));
  const count = (status: DoctorStatus) =>
    report.checks.filter((check) => check.status === status).length;
  return [
    ...report.checks.map(
      ({ status, name, message, hint }) =>
        `${status}  ${name.padEnd(width)}  ${message}${hint ? `. Fix: ${hint}` : ""}`,
    ),
    `Result: ${report.ok ? "OK" : "FAILED"} on ${report.network} (${count("pass")} pass, ${count("warn")} warn, ${count("fail")} fail)`,
  ].join("\n");
}
