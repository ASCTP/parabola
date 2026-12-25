import { afterEach, describe, expect, it, vi } from "vitest";
import { executeTransfer } from "../src/execution/executor.js";
import { MemoryTransferStore } from "../src/execution/memory-store.js";
import { syncArcBurns } from "../src/indexer/arc-sync.js";
import { MemoryIndexerCursorStore } from "../src/indexer/cursor.js";
import { syncStellarMints } from "../src/indexer/stellar-sync.js";
import {
  fetchFastTransferFeeBps,
  getAttestation,
  pollForAttestation,
} from "../src/iris/poll.js";
import type { SettlementDependencies } from "../src/kernel/contracts.js";
import { createSettlementKernel } from "../src/kernel/kernel.js";
import {
  extractTraceContext,
  formatTraceparent,
  injectTraceContext,
  isValidTraceContext,
  MemoryTracer,
  noopSpan,
  noopTracer,
  parseTraceparent,
  runInSpan,
  type SpanAttributes,
  type TraceContext,
} from "../src/observability.js";
import {
  createOpenTelemetryTracer,
  OpenTelemetryTracer,
  type OtelSpan,
  type OtelSpanContext,
  type OtelSpanStatus,
  type OtelTracer,
} from "../src/otel.js";
import { createDefaultSettlementDependencies } from "../src/providers/default.js";
import { createSettlementRuntime } from "../src/runtime.js";
import type { TransferParams } from "../src/types.js";
import { WebhookDispatcher } from "../src/webhooks/dispatcher.js";
import { MemoryWebhookDeliveryStore } from "../src/webhooks/memory-store.js";
import { transferWebhookEvent } from "../src/webhooks/transfer-event.js";
import { createIndexerWorker } from "../src/worker.js";
import { buildBurnMessage } from "./helpers/cctp-message.js";
import {
  ARC_SIGNER,
  fakeChainAdapter,
  STELLAR_SIGNER,
} from "./helpers/fake-chain-adapter.js";

const RECIPIENT = "GDQP2KPQGKIHYJGXNUIYOMHARUARCA7DJT5FO2FFOOKY3B2WSQHG4W37";
const CANARY_STELLAR_SECRET =
  "SCZANGBA5YHTNYVVV4C3U252E2B6P6F5T3U6MM63WBSBZATAQI3EBTQ4";
const CANARY_WEBHOOK_SECRET = "whsec_CANARY_TOP_SECRET_999";
const CANARY_BEARER = "Bearer CANARY_AUTH_TOKEN_XYZ";
const CANARY_PRIVATE_KEY = "0xCANARY_PRIVATE_KEY_DO_NOT_LEAK";

function baseTransferParams(
  overrides: Partial<TransferParams> = {},
): TransferParams {
  return {
    from: "arc",
    to: "stellar",
    amount: "25",
    speed: "fast",
    recipient: RECIPIENT,
    network: "testnet",
    signer: ARC_SIGNER,
    options: {
      destinationSigner: STELLAR_SIGNER,
    },
    ...overrides,
  } as TransferParams;
}

function makeDeps(
  tracer: MemoryTracer | OpenTelemetryTracer,
  overrides: Partial<SettlementDependencies> = {},
): SettlementDependencies {
  const message = buildBurnMessage({ forwardRecipient: RECIPIENT });
  return {
    chains: {
      arc: fakeChainAdapter("arc"),
      stellar: fakeChainAdapter("stellar"),
    },
    attestations: {
      async read(req) {
        return runInSpan(
          tracer,
          "parabola.iris.request",
          {
            "parabola.iris.operation": "attestation_read",
            "parabola.network": req.network,
            "parabola.tx.burn": req.transactionHash,
          },
          req.traceContext,
          async () => ({
            status: "complete" as const,
            message,
            attestation: "0xatt1",
          }),
        );
      },
      async poll(req) {
        return runInSpan(
          tracer,
          "parabola.iris.request",
          {
            "parabola.iris.operation": "attestation_poll",
            "parabola.network": req.network,
            "parabola.tx.burn": req.transactionHash,
            ...(req.route ? { "parabola.route": req.route } : {}),
            ...(req.idempotencyKey
              ? { "parabola.idempotency_key": req.idempotencyKey }
              : {}),
          },
          req.traceContext,
          async () => ({
            status: "complete" as const,
            message,
            attestation: "0xatt1",
          }),
        );
      },
    },
    fees: {
      async fastTransferFeeBps(req) {
        return runInSpan(
          tracer,
          "parabola.iris.request",
          {
            "parabola.iris.operation": "fees",
            "parabola.route": `${req.from}->${req.to}`,
            "parabola.network": req.network,
            ...(req.idempotencyKey
              ? { "parabola.idempotency_key": req.idempotencyKey }
              : {}),
          },
          req.traceContext,
          async () => 10,
        );
      },
    },
    tracer,
    ...overrides,
  };
}

const PARENT_SPAN_KEY = Symbol("parabola.test.parent-span");

/**
 * Minimal immutable Context with the getValue/setValue/deleteValue semantics
 * that the OpenTelemetry SDK relies on when it reads a parent span.
 */
class FakeOtelContext {
  private readonly values: ReadonlyMap<symbol, unknown>;

  constructor(values: ReadonlyMap<symbol, unknown> = new Map()) {
    this.values = values;
  }

  getValue(key: symbol): unknown {
    return this.values.get(key);
  }

  setValue(key: symbol, value: unknown): FakeOtelContext {
    const next = new Map(this.values);
    next.set(key, value);
    return new FakeOtelContext(next);
  }

  deleteValue(key: symbol): FakeOtelContext {
    const next = new Map(this.values);
    next.delete(key);
    return new FakeOtelContext(next);
  }
}

function fakeOtelParentContext(parent: TraceContext): FakeOtelContext {
  return new FakeOtelContext().setValue(PARENT_SPAN_KEY, {
    traceId: parent.traceId,
    spanId: parent.spanId,
    traceFlags: parent.traceFlags ?? 1,
    isRemote: true,
  });
}

interface FakeOtelRecord {
  name: string;
  attributes: SpanAttributes;
  parentSpan: OtelSpanContext | undefined;
  spanContext: OtelSpanContext;
  exceptions: unknown[];
  statuses: OtelSpanStatus[];
  endCalls: number;
}

function createFakeOtelTracer() {
  const records: FakeOtelRecord[] = [];
  let seq = 1;

  const tracer: OtelTracer = {
    startSpan(name, options, parentContext) {
      const id = seq++;
      let parentSpan: OtelSpanContext | undefined;
      if (parentContext !== undefined) {
        // Mirrors the SDK, which reads the parent through Context.getValue.
        const readable = parentContext as {
          getValue?: (key: symbol) => unknown;
        };
        if (typeof readable.getValue !== "function") {
          throw new TypeError("context.getValue is not a function");
        }
        parentSpan = readable.getValue(PARENT_SPAN_KEY) as
          | OtelSpanContext
          | undefined;
      }
      const traceId = parentSpan?.traceId ?? id.toString(16).padStart(32, "a");
      const spanId = id.toString(16).padStart(16, "b");
      const spanContext: OtelSpanContext = {
        traceId,
        spanId,
        traceFlags: 1,
        traceState:
          id % 2 === 0
            ? { serialize: () => "vendor=otel" }
            : "vendor=string-state",
      };
      const record: FakeOtelRecord = {
        name,
        attributes: { ...(options?.attributes ?? {}) },
        parentSpan,
        spanContext,
        exceptions: [],
        statuses: [],
        endCalls: 0,
      };
      records.push(record);

      const span: OtelSpan = {
        spanContext: () => spanContext,
        setAttribute(key, value) {
          record.attributes[key] = value;
        },
        recordException(exception) {
          record.exceptions.push(exception);
        },
        setStatus(status) {
          record.statuses.push(status);
        },
        end() {
          record.endCalls += 1;
        },
      };
      return span;
    },
  };

  return { tracer, records };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("W3C traceparent and noopTracer", () => {
  it("formats, parses, injects, and extracts W3C traceparent headers", () => {
    const context: TraceContext = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
      traceState: "parabola=1",
    };

    const header = formatTraceparent(context);
    expect(header).toBe(
      "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    );
    expect(parseTraceparent(header)).toEqual({
      traceId: context.traceId,
      spanId: context.spanId,
      traceFlags: 1,
    });

    const headers: Record<string, string> = {};
    injectTraceContext(context, headers);
    expect(headers).toEqual({
      traceparent: header,
      tracestate: "parabola=1",
    });

    expect(
      extractTraceContext({
        TraceParent: header.toUpperCase(),
        TraceState: "parabola=1",
        "x-unused": undefined,
      }),
    ).toEqual(context);

    // Rejects invalid headers and zero IDs
    expect(parseTraceparent("invalid")).toBeUndefined();
    expect(
      parseTraceparent(
        "ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      ),
    ).toBeUndefined();
    expect(
      parseTraceparent(
        "00-00000000000000000000000000000000-00f067aa0ba902b7-01",
      ),
    ).toBeUndefined();
    expect(
      parseTraceparent(
        "00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01",
      ),
    ).toBeUndefined();
    expect(extractTraceContext({})).toBeUndefined();
    expect(extractTraceContext({ traceparent: "bad" })).toBeUndefined();
    expect(formatTraceparent({ traceId: "bad", spanId: "bad" })).toBe("");
    expect(isValidTraceContext(undefined)).toBe(false);
  });

  it("provides a safe no-op tracer and span", () => {
    const span = noopTracer.startSpan("ignored", { a: 1 });
    expect(span).toBe(noopSpan);
    expect(span.toTraceparent()).toBe("");
    const headers: Record<string, string> = {};
    span.inject(headers);
    expect(headers).toEqual({});
    span.setAttribute("k", "v");
    span.recordError(new Error("boom"));
    span.end();

    const valid: TraceContext = {
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      traceFlags: 1,
    };
    noopTracer.inject?.(valid, headers);
    expect(noopTracer.extract?.(headers)).toEqual(valid);
  });

  it("records spans in MemoryTracer with idempotent end and reset", () => {
    const tracer = new MemoryTracer();
    const root = tracer.startSpan("root", { "parabola.network": "testnet" });
    const child = tracer.startSpan("child", undefined, root);
    child.setAttribute("step", 2);
    child.recordError("plain string error");
    child.end();
    child.setAttribute("ignored_after_end", true);
    child.recordError(new Error("ignored_after_end"));
    child.end();
    root.end();

    const headers: Record<string, string> = {};
    child.inject(headers);
    expect(tracer.extract(headers)).toEqual(child.context);
    expect(child.toTraceparent()).toBe(headers.traceparent);
    const otherHeaders: Record<string, string> = {};
    tracer.inject(root.context, otherHeaders);
    expect(otherHeaders.traceparent).toBe(root.toTraceparent());

    const snap = tracer.snapshot();
    expect(snap).toHaveLength(2);
    expect(snap[1]?.parentSpanId).toBe(snap[0]?.context.spanId);
    expect(snap[1]?.context.traceId).toBe(snap[0]?.context.traceId);
    expect(snap[1]?.attributes).toEqual({ step: 2 });
    expect(snap[1]?.errors).toEqual(["plain string error"]);
    expect(snap.every((s) => s.ended)).toBe(true);

    tracer.reset();
    expect(tracer.snapshot()).toEqual([]);
  });
});

describe("OpenTelemetryTracer adapter (@asctp/parabola/otel)", () => {
  it("adapts an injected OtelTracer, links parent contexts, records errors, and ends once", () => {
    const fake = createFakeOtelTracer();
    const bridgeCalls: TraceContext[] = [];
    const tracer = createOpenTelemetryTracer(fake.tracer, {
      createParentContext(parent) {
        bridgeCalls.push(parent);
        return fakeOtelParentContext(parent);
      },
    });
    expect(tracer).toBeInstanceOf(OpenTelemetryTracer);

    const root = tracer.startSpan("parabola.transfer", {
      "parabola.route": "arc->stellar",
      secret: CANARY_WEBHOOK_SECRET,
    });
    const child = tracer.startSpan(
      "parabola.phase.burn",
      { "parabola.network": "testnet" },
      root,
    );
    child.setAttribute("parabola.tx.burn", "0xburn");
    child.setAttribute("api_key", CANARY_PRIVATE_KEY);
    child.recordError(new Error("rpc failed"));
    child.end();
    child.setAttribute("after_end", true);
    child.recordError(new Error("ignored"));
    child.end();
    root.end();

    expect(bridgeCalls).toHaveLength(1);
    expect(fake.records).toHaveLength(2);
    expect(fake.records[0]?.attributes).toEqual({
      "parabola.route": "arc->stellar",
    });
    expect(fake.records[1]?.parentSpan).toMatchObject({
      traceId: root.context.traceId,
      spanId: root.context.spanId,
      isRemote: true,
    });
    expect(fake.records[1]?.attributes).toEqual({
      "parabola.network": "testnet",
      "parabola.tx.burn": "0xburn",
    });
    expect(fake.records[1]?.exceptions).toHaveLength(1);
    expect(fake.records[1]?.statuses).toEqual([
      { code: 2, message: "rpc failed" },
    ]);
    expect(fake.records[1]?.endCalls).toBe(1);

    const headers: Record<string, string> = {};
    child.inject(headers);
    expect(headers.traceparent).toBe(child.toTraceparent());
    expect(headers.tracestate).toBe("vendor=otel");
    expect(tracer.extract(headers)).toEqual({
      traceId: child.context.traceId,
      spanId: child.context.spanId,
      traceFlags: 1,
      traceState: "vendor=otel",
    });

    const outHeaders: Record<string, string> = {};
    tracer.inject(root.context, outHeaders);
    expect(outHeaders.traceparent).toBe(root.toTraceparent());
  });

  it("throws a clear error before creating a child span when no createParentContext is supplied", () => {
    const fake = createFakeOtelTracer();
    const tracer = createOpenTelemetryTracer(fake.tracer);
    const root = tracer.startSpan("root");

    expect(() => tracer.startSpan("child", undefined, root.context)).toThrow(
      /createParentContext/,
    );
    expect(fake.records).toHaveLength(1);

    const orphan = tracer.startSpan("orphan");
    orphan.recordError("non-error failure");
    orphan.end();
    root.end();
    expect(fake.records[1]?.statuses).toEqual([
      { code: 2, message: "non-error failure" },
    ]);
  });

  it("redacts keyed URLs, bearer values, and Stellar seeds from exported errors", () => {
    const rpcKey = "cnry0123456789abcdefABCDEF";
    const message =
      `rpc failed at https://eth-sepolia.g.alchemy.com/v2/${rpcKey} ` +
      `via https://user:${rpcKey}@rpc.example.com/?apiKey=${rpcKey} ` +
      `auth ${CANARY_BEARER} seed ${CANARY_STELLAR_SECRET}`;

    const fake = createFakeOtelTracer();
    const tracer = createOpenTelemetryTracer(fake.tracer, {
      createParentContext: fakeOtelParentContext,
    });
    const span = tracer.startSpan("parabola.iris.request");
    span.recordError(new Error(message));
    span.end();

    const record = fake.records[0];
    const exported = JSON.stringify({
      exceptions: record?.exceptions.map((exception) =>
        exception instanceof Error
          ? {
              name: exception.name,
              message: exception.message,
              stack: exception.stack,
            }
          : exception,
      ),
      statuses: record?.statuses,
    });
    expect(exported).not.toContain(rpcKey);
    expect(exported).not.toContain(CANARY_STELLAR_SECRET);
    expect(exported).not.toContain("CANARY_AUTH_TOKEN_XYZ");
    expect(record?.exceptions[0]).toBeInstanceOf(Error);
    expect(record?.statuses[0]?.message).toContain(
      "https://eth-sepolia.g.alchemy.com/v2/[redacted]",
    );

    const memory = new MemoryTracer();
    const memorySpan = memory.startSpan("parabola.iris.request");
    memorySpan.recordError(new Error(message));
    memorySpan.end();
    const errors = memory.snapshot()[0]?.errors ?? [];
    expect(errors.join("\n")).not.toContain(rpcKey);
    expect(errors.join("\n")).not.toContain(CANARY_STELLAR_SECRET);
  });

  it("links the parent through a Context with getValue and setValue semantics", () => {
    const fake = createFakeOtelTracer();
    const tracer = createOpenTelemetryTracer(fake.tracer, {
      createParentContext: fakeOtelParentContext,
    });
    const root = tracer.startSpan("root");
    const child = tracer.startSpan("child", undefined, root.context);
    child.end();
    root.end();

    const parentContext = fake.records[1]?.parentSpan;
    expect(parentContext).toEqual({
      traceId: root.context.traceId,
      spanId: root.context.spanId,
      traceFlags: 1,
      isRemote: true,
    });
    expect(child.context.traceId).toBe(root.context.traceId);
  });
});

describe("transfer tracing (full and resumed across workers)", () => {
  it("emits nested spans with route, network, idempotency key, and tx hashes for a full transfer", async () => {
    const tracer = new MemoryTracer();
    const store = new MemoryTransferStore();
    const kernel = createSettlementKernel(makeDeps(tracer));

    const { record, result } = await executeTransfer(
      kernel,
      store,
      baseTransferParams(),
      { idempotencyKey: "order-full-1", tracer },
    );

    expect(result.status).toBe("success");
    expect(record.traceContext).toBeDefined();
    expect(isValidTraceContext(record.traceContext)).toBe(true);

    const spans = tracer.snapshot();
    expect(spans.every((s) => s.ended)).toBe(true);

    const root = spans.find((s) => s.name === "parabola.transfer");
    expect(root).toBeDefined();
    expect(root?.context).toEqual(record.traceContext);
    expect(root?.attributes).toMatchObject({
      "parabola.route": "arc->stellar",
      "parabola.network": "testnet",
      "parabola.idempotency_key": "order-full-1",
      "parabola.tx.burn": "burn-arc-stellar",
      "parabola.tx.mint": "mint-arc-stellar",
      "parabola.phase": "minted",
    });

    // Every span belongs to the same traceId
    for (const span of spans) {
      expect(span.context.traceId).toBe(root?.context.traceId);
    }

    const plan = spans.find((s) => s.name === "parabola.phase.plan");
    const feeReq = spans.find(
      (s) =>
        s.name === "parabola.iris.request" &&
        s.attributes["parabola.iris.operation"] === "fees",
    );
    const chainRead = spans.find((s) => s.name === "parabola.chain.read");
    const burnPhase = spans.find((s) => s.name === "parabola.phase.burn");
    const burnSubmit = spans.find(
      (s) =>
        s.name === "parabola.chain.submit" &&
        s.attributes["parabola.chain.operation"] === "burn",
    );
    const attPhase = spans.find((s) => s.name === "parabola.phase.attestation");
    const attReq = spans.find(
      (s) =>
        s.name === "parabola.iris.request" &&
        s.attributes["parabola.iris.operation"] === "attestation_poll",
    );
    const mintPhase = spans.find((s) => s.name === "parabola.phase.mint");
    const mintSubmit = spans.find(
      (s) =>
        s.name === "parabola.chain.submit" &&
        s.attributes["parabola.chain.operation"] === "mint",
    );

    expect(plan?.parentSpanId).toBe(root?.context.spanId);
    expect(feeReq?.parentSpanId).toBe(plan?.context.spanId);
    expect(chainRead?.parentSpanId).toBe(plan?.context.spanId);
    expect(chainRead?.attributes).toMatchObject({
      "parabola.chain": "stellar",
      "parabola.chain.operation": "assert_can_receive",
      "parabola.idempotency_key": "order-full-1",
    });

    expect(burnPhase?.parentSpanId).toBe(root?.context.spanId);
    expect(burnSubmit?.parentSpanId).toBe(burnPhase?.context.spanId);
    expect(burnSubmit?.attributes["parabola.tx.burn"]).toBe("burn-arc-stellar");

    expect(attPhase?.parentSpanId).toBe(root?.context.spanId);
    expect(attReq?.parentSpanId).toBe(attPhase?.context.spanId);
    expect(attReq?.attributes["parabola.tx.burn"]).toBe("burn-arc-stellar");

    expect(mintPhase?.parentSpanId).toBe(root?.context.spanId);
    expect(mintSubmit?.parentSpanId).toBe(mintPhase?.context.spanId);
    expect(mintSubmit?.attributes["parabola.tx.mint"]).toBe("mint-arc-stellar");
  });

  it("continues the same trace when another worker resumes a recoverable transfer", async () => {
    const tracer = new MemoryTracer();
    const store = new MemoryTransferStore();
    const message = buildBurnMessage({ forwardRecipient: RECIPIENT });

    let attempts = 0;
    const deps = makeDeps(tracer, {
      attestations: {
        async read() {
          return { status: "complete", message, attestation: "0xatt2" };
        },
        async poll(req) {
          attempts += 1;
          return runInSpan(
            tracer,
            "parabola.iris.request",
            {
              "parabola.iris.operation": "attestation_poll",
              "parabola.network": req.network,
              "parabola.tx.burn": req.transactionHash,
            },
            req.traceContext,
            async () => {
              if (attempts === 1) {
                throw new Error("temporary iris outage");
              }
              return { status: "complete", message, attestation: "0xatt2" };
            },
          );
        },
      },
    });
    const kernel = createSettlementKernel(deps);

    // Worker 1 burns, then fails during attestation
    await expect(
      executeTransfer(kernel, store, baseTransferParams(), {
        idempotencyKey: "order-resume-1",
        owner: "worker-1",
        tracer,
      }),
    ).rejects.toThrow("temporary iris outage");

    const storedAfterFail = await store.get("order-resume-1");
    expect(storedAfterFail?.phase).toBe("recoverable");
    expect(storedAfterFail?.traceContext).toBeDefined();
    expect(tracer.snapshot().every((s) => s.ended)).toBe(true);

    const worker1Count = tracer.snapshot().length;

    // Worker 2 resumes the transfer using the stored traceContext
    const resumed = await executeTransfer(kernel, store, baseTransferParams(), {
      idempotencyKey: "order-resume-1",
      owner: "worker-2",
      tracer,
    });

    expect(resumed.result.status).toBe("success");
    expect(resumed.record.traceContext).toEqual(storedAfterFail?.traceContext);

    const allSpans = tracer.snapshot();
    expect(allSpans.every((s) => s.ended)).toBe(true);

    const worker2Spans = allSpans.slice(worker1Count);
    const resumeRoot = worker2Spans.find(
      (s) => s.name === "parabola.transfer.resume",
    );
    expect(resumeRoot).toBeDefined();
    expect(resumeRoot?.context.traceId).toBe(
      storedAfterFail?.traceContext?.traceId,
    );
    expect(resumeRoot?.parentSpanId).toBe(
      storedAfterFail?.traceContext?.spanId,
    );
    expect(resumeRoot?.attributes).toMatchObject({
      "parabola.route": "arc->stellar",
      "parabola.network": "testnet",
      "parabola.idempotency_key": "order-resume-1",
      "parabola.transfer.resumed": true,
      "parabola.tx.burn": "burn-arc-stellar",
      "parabola.tx.mint": "mint-arc-stellar",
    });

    // All resumed child spans share the original traceId and nest under resumeRoot
    for (const span of worker2Spans) {
      expect(span.context.traceId).toBe(storedAfterFail?.traceContext?.traceId);
    }
    const resumedAtt = worker2Spans.find(
      (s) => s.name === "parabola.phase.attestation",
    );
    const resumedRead = worker2Spans.find(
      (s) => s.name === "parabola.chain.read",
    );
    const resumedMint = worker2Spans.find(
      (s) => s.name === "parabola.phase.mint",
    );
    const resumedSubmit = worker2Spans.find(
      (s) => s.name === "parabola.chain.submit",
    );
    expect(resumedAtt?.parentSpanId).toBe(resumeRoot?.context.spanId);
    expect(resumedRead?.parentSpanId).toBe(resumeRoot?.context.spanId);
    expect(resumedMint?.parentSpanId).toBe(resumeRoot?.context.spanId);
    expect(resumedSubmit?.parentSpanId).toBe(resumedMint?.context.spanId);
  });

  it("traces direct kernel.transfer, kernel.completeMint, and kernel.resolveBurn calls and always ends spans on errors", async () => {
    const tracer = new MemoryTracer();
    const kernel = createSettlementKernel(
      makeDeps(tracer, {
        chains: {
          arc: {
            ...fakeChainAdapter("arc"),
            async burn() {
              throw new Error("burn reverted");
            },
          },
          stellar: fakeChainAdapter("stellar"),
        },
      }),
    );

    await expect(kernel.transfer(baseTransferParams())).rejects.toThrow(
      "burn reverted",
    );

    const resolved = await kernel.resolveBurn({
      from: "arc",
      burnTxHash: "0xburn-resolve",
      network: "testnet",
    });
    expect(resolved.attestation).toBe("0xatt1");

    const completed = await kernel.completeMint({
      from: "arc",
      to: "stellar",
      burnTxHash: "0xburn-complete",
      network: "testnet",
      signer: STELLAR_SIGNER,
    });
    expect(completed.mintTxHash).toBe("mint-arc-stellar");

    const spans = tracer.snapshot();
    expect(spans.every((s) => s.ended)).toBe(true);
    const failedBurn = spans.find(
      (s) =>
        s.name === "parabola.chain.submit" &&
        s.attributes["parabola.chain.operation"] === "burn",
    );
    expect(failedBurn?.errors).toContain("burn reverted");
    expect(spans.some((s) => s.name === "parabola.resolve_burn")).toBe(true);
    expect(spans.some((s) => s.name === "parabola.complete_mint")).toBe(true);
  });
});

describe("Iris HTTP request spans and abort handling", () => {
  it("emits a child span per Iris request including retries and closes spans on abort", async () => {
    const tracer = new MemoryTracer();
    const parent = tracer.startSpan("parabola.phase.attestation");
    let call = 0;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (init?.signal?.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        if (url.includes("/fees/")) {
          return new Response(
            JSON.stringify([{ finalityThreshold: 1000, minimumFee: 5 }]),
            { status: 200 },
          );
        }
        call += 1;
        if (call === 1) {
          return new Response("not found", { status: 404 });
        }
        if (call === 2) {
          return new Response(
            JSON.stringify({
              messages: [
                {
                  message: "0x01",
                  attestation: null,
                  eventNonce:
                    "0x0000000000000000000000000000000000000000000000000000000000000001",
                  cctpVersion: 2,
                  status: "pending_confirmations",
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            messages: [
              {
                message: "0x01",
                attestation: "0x02",
                eventNonce:
                  "0x0000000000000000000000000000000000000000000000000000000000000001",
                cctpVersion: 2,
                status: "complete",
              },
            ],
          }),
          { status: 200 },
        );
      }),
    );

    const feeBps = await fetchFastTransferFeeBps(26, 27, true, {
      tracer,
      parentTraceContext: parent.context,
      route: "arc->stellar",
      network: "testnet",
      idempotencyKey: "iris-order-1",
    });
    expect(feeBps).toBe(5);

    const msg = await pollForAttestation({
      sourceDomain: 26,
      transactionHash: "0xburn-iris",
      useSandbox: true,
      pollInterval: 1,
      pollTimeout: 1_000,
      tracer,
      parentTraceContext: parent.context,
      route: "arc->stellar",
      network: "testnet",
      idempotencyKey: "iris-order-1",
    });
    expect(msg.status).toBe("complete");

    // Aborted Iris request still records error and ends span
    const abortController = new AbortController();
    abortController.abort(new Error("request aborted"));
    await expect(
      getAttestation({
        sourceDomain: 26,
        transactionHash: "0xburn-aborted",
        useSandbox: true,
        tracer,
        parentTraceContext: parent.context,
        signal: abortController.signal,
      }),
    ).rejects.toThrow();

    parent.end();

    const irisSpans = tracer
      .snapshot()
      .filter((s) => s.name === "parabola.iris.request");
    expect(irisSpans).toHaveLength(5); // 1 fees + 3 poll attempts + 1 aborted read
    expect(irisSpans.every((s) => s.ended)).toBe(true);
    expect(
      irisSpans.every((s) => s.parentSpanId === parent.context.spanId),
    ).toBe(true);
    expect(
      irisSpans
        .filter(
          (s) => s.attributes["parabola.iris.operation"] === "attestation_poll",
        )
        .map((s) => s.attributes["parabola.iris.outcome"]),
    ).toEqual(["not_indexed", "pending", "complete"]);
    expect(irisSpans[4]?.errors.length).toBeGreaterThan(0);

    // Also cover default dependencies factory with tracer
    const defaultDeps = createDefaultSettlementDependencies({ tracer });
    expect(defaultDeps.tracer).toBe(tracer);
    const readViaAdapter = await defaultDeps.attestations.read({
      source: "arc",
      transactionHash: "0xburn-iris",
      network: "testnet",
      traceContext: parent.context,
    });
    expect(readViaAdapter.status).toBe("complete");
    const feeViaAdapter = await defaultDeps.fees.fastTransferFeeBps({
      from: "arc",
      to: "stellar",
      network: "testnet",
      traceContext: parent.context,
    });
    expect(feeViaAdapter).toBe(5);
  });
});

describe("indexer and worker tracing", () => {
  it("emits sync, chain.read, cycle, and task spans and closes all spans on failure", async () => {
    const tracer = new MemoryTracer();
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();

    await syncArcBurns(store, {
      network: "testnet",
      startBlock: 10n,
      confirmations: 0,
      cursorStore,
      tracer,
      reader: {
        getBlockNumber: async () => 12n,
        getBlock: async () => ({
          hash: "0x1111111111111111111111111111111111111111111111111111111111111111",
        }),
      },
    });

    await syncStellarMints(store, {
      network: "testnet",
      startLedger: 100,
      cursorStore,
      tracer,
      ledgerReader: {
        getLatestLedger: async () => ({
          sequence: 101,
          hash: "2222222222222222222222222222222222222222222222222222222222222222",
        }),
        getLedger: async (sequence) => ({
          sequence,
          hash: "2222222222222222222222222222222222222222222222222222222222222222",
        }),
      },
      eventReader: {
        getEvents: async () => ({ events: [], latestLedger: 101 }) as never,
      },
    });

    const runtime = createSettlementRuntime(store, { tracer });
    const worker = createIndexerWorker({
      runtime: {
        ...runtime,
        syncArcBurns: async () => {
          throw new Error("arc rpc down");
        },
        syncArcMints: async () => ({
          summary: {
            reconciled: [],
            unmatched: [],
            ambiguous: [],
            skipped: [],
            busy: [],
          },
          fromBlock: 1n,
          toBlock: 1n,
          rewound: false,
        }),
      },
      cursorStore,
      arc: { network: "testnet", startBlock: 1n, confirmations: 0 },
      tracer,
    });
    const cycle = await worker.runOnce();
    expect(cycle.tasks.find((t) => t.task === "arc-burns")?.ok).toBe(false);

    const spans = tracer.snapshot();
    expect(spans.every((s) => s.ended)).toBe(true);
    expect(spans.some((s) => s.name === "parabola.indexer.sync")).toBe(true);
    expect(spans.some((s) => s.name === "parabola.chain.read")).toBe(true);
    expect(spans.some((s) => s.name === "parabola.indexer.cycle")).toBe(true);
    const failedTask = spans.find(
      (s) =>
        s.name === "parabola.indexer.task" &&
        s.attributes["parabola.indexer.task"] === "arc-burns",
    );
    expect(failedTask?.errors).toContain("arc rpc down");
  });

  it("keeps indexer and cycle spans when the tracer is set only on the runtime", async () => {
    const tracer = new MemoryTracer();
    const store = new MemoryTransferStore();
    const cursorStore = new MemoryIndexerCursorStore();
    const runtime = createSettlementRuntime(store, { tracer });
    const worker = createIndexerWorker({
      runtime: {
        ...runtime,
        syncArcBurns: (syncOptions) =>
          runtime.syncArcBurns({
            ...syncOptions,
            reader: {
              getBlockNumber: async () => 12n,
              getBlock: async () => ({
                hash: "0x1111111111111111111111111111111111111111111111111111111111111111",
              }),
            },
          }),
      },
      cursorStore,
      arc: {
        network: "testnet",
        startBlock: 10n,
        confirmations: 0,
        mints: false,
      },
    });

    await worker.runOnce();

    const spans = tracer.snapshot();
    expect(spans.every((s) => s.ended)).toBe(true);
    expect(spans.some((s) => s.name === "parabola.indexer.cycle")).toBe(true);
    expect(spans.some((s) => s.name === "parabola.indexer.task")).toBe(true);
    expect(spans.some((s) => s.name === "parabola.indexer.sync")).toBe(true);
  });
});

describe("webhook W3C traceparent propagation and canary secret safety", () => {
  it("propagates W3C traceparent headers from TransferRecord traceContext and ends spans on failure/abort", async () => {
    const tracer = new MemoryTracer();
    const transferStore = new MemoryTransferStore();
    const kernel = createSettlementKernel(makeDeps(tracer));

    const { record } = await executeTransfer(
      kernel,
      transferStore,
      baseTransferParams({
        options: {
          destinationSigner: {
            publicKey: "GABCD",
            signTransaction: async () => CANARY_STELLAR_SECRET,
          },
        },
      }),
      { idempotencyKey: "order-webhook-1", tracer },
    );

    const event = transferWebhookEvent(record, { id: "evt-1" });
    expect(event.traceContext).toEqual(record.traceContext);

    const capturedHeaders: Record<string, string>[] = [];
    const deliveryStore = new MemoryWebhookDeliveryStore();
    const dispatcher = new WebhookDispatcher({
      endpoints: [
        {
          id: "ep-1",
          url: "https://receiver.example/webhook",
          secret: CANARY_WEBHOOK_SECRET,
        },
      ],
      store: deliveryStore,
      tracer,
      http: async (_url, req) => {
        capturedHeaders.push({ ...req.headers });
        return {
          status: 200,
          ok: true,
          headers: { get: () => null },
        };
      },
    });

    await dispatcher.enqueue(event);
    const dispatchResult = await dispatcher.dispatchDue();
    expect(dispatchResult.deliveries[0]?.status).toBe("delivered");

    const deliverSpan = tracer
      .snapshot()
      .find((s) => s.name === "parabola.webhook.deliver");
    expect(deliverSpan).toBeDefined();
    if (!deliverSpan || !record.traceContext) {
      throw new Error("Expected deliverSpan and record.traceContext");
    }
    expect(deliverSpan.context.traceId).toBe(record.traceContext.traceId);
    expect(deliverSpan.parentSpanId).toBe(record.traceContext.spanId);
    expect(deliverSpan.ended).toBe(true);

    const sentTraceparent = capturedHeaders[0]?.traceparent;
    expect(sentTraceparent).toBe(formatTraceparent(deliverSpan.context));
    expect(parseTraceparent(sentTraceparent ?? "")?.traceId).toBe(
      record.traceContext.traceId,
    );

    // Without an active tracer, dispatcher still forwards record traceContext as W3C traceparent
    const noopHeaders: Record<string, string>[] = [];
    const noopDispatcher = new WebhookDispatcher({
      endpoints: [
        {
          id: "ep-noop",
          url: "https://receiver.example/noop",
          secret: CANARY_WEBHOOK_SECRET,
        },
      ],
      store: new MemoryWebhookDeliveryStore(),
      http: async (_url, req) => {
        noopHeaders.push({ ...req.headers });
        throw new DOMException("Timed out", "AbortError");
      },
    });
    await noopDispatcher.enqueue(event);
    const failedDispatch = await noopDispatcher.dispatchDue();
    expect(failedDispatch.deliveries[0]?.status).toBe("pending");
    expect(noopHeaders[0]?.traceparent).toBe(
      formatTraceparent(record.traceContext),
    );

    // Canary secret check across ALL spans (including direct sensitive-key & value attempts)
    const canarySpan = tracer.startSpan("canary.check", {
      "parabola.idempotency_key": "order-webhook-1",
      secret: CANARY_WEBHOOK_SECRET,
      webhook_secret: CANARY_WEBHOOK_SECRET,
      privateKey: CANARY_PRIVATE_KEY,
      authorization: CANARY_BEARER,
      signer: CANARY_STELLAR_SECRET,
      innocent_field_with_seed: CANARY_STELLAR_SECRET,
      innocent_field_with_bearer: CANARY_BEARER,
    });
    canarySpan.setAttribute("token", CANARY_BEARER);
    canarySpan.setAttribute("safe_key", CANARY_STELLAR_SECRET);
    canarySpan.end();

    const serializedAllAttributes = JSON.stringify(
      tracer.snapshot().map((s) => s.attributes),
    );
    expect(serializedAllAttributes).not.toContain(CANARY_STELLAR_SECRET);
    expect(serializedAllAttributes).not.toContain(CANARY_WEBHOOK_SECRET);
    expect(serializedAllAttributes).not.toContain(CANARY_BEARER);
    expect(serializedAllAttributes).not.toContain(CANARY_PRIVATE_KEY);
    expect(tracer.snapshot().every((s) => s.ended)).toBe(true);
  });
});
