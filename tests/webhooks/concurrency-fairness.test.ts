import { describe, expect, it } from "vitest";
import { MemoryMetrics } from "../../src/observability.js";
import type {
  WebhookEndpoint,
  WebhookEvent,
  WebhookFetch,
  WebhookHttpResponse,
} from "../../src/webhooks/contracts.js";
import {
  selectRoundRobinByEndpoint,
  WebhookDispatcher,
} from "../../src/webhooks/dispatcher.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";

const BASE_NOW = 1_700_000_000_000;

function okResponse(status = 200): WebhookHttpResponse {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
  };
}

function makeEndpoint(
  id: string,
  overrides: Partial<WebhookEndpoint> = {},
): WebhookEndpoint {
  return {
    id,
    url: `https://${id}.example.com/hooks`,
    secret: `whsec_${id}`,
    ...overrides,
  };
}

function makeEvent(id: string, now = BASE_NOW): WebhookEvent {
  return {
    id,
    type: "transfer.minted",
    createdAt: now,
    data: { idempotencyKey: id },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("WebhookDispatcher concurrency, rate limits, fairness, and adaptive backoff", () => {
  it("interleaves due deliveries round-robin by endpoint under skew", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const order: string[] = [];
    const http: WebhookFetch = async (url) => {
      order.push(new URL(url).hostname.split(".")[0] as string);
      return okResponse();
    };

    const dispatcher = new WebhookDispatcher({
      endpoints: [
        makeEndpoint("heavy", { events: ["heavy.event"] }),
        makeEndpoint("light", { events: ["light.event"] }),
      ],
      store,
      http,
      now: () => BASE_NOW,
      concurrency: 1,
    });

    for (let i = 1; i <= 4; i += 1) {
      await dispatcher.enqueue({
        ...makeEvent(`h${i}`),
        type: "heavy.event",
      });
    }
    for (let i = 1; i <= 2; i += 1) {
      await dispatcher.enqueue({
        ...makeEvent(`l${i}`),
        type: "light.event",
      });
    }

    const due = await store.listDue(BASE_NOW);
    expect(
      selectRoundRobinByEndpoint(due).map((item) => item.endpointId),
    ).toEqual(["heavy", "light", "heavy", "light", "heavy", "heavy"]);

    await dispatcher.dispatchDue(BASE_NOW);
    expect(order).toEqual([
      "heavy",
      "light",
      "heavy",
      "light",
      "heavy",
      "heavy",
    ]);
  });

  it("enforces global concurrency and per-endpoint concurrency limits", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const metrics = new MemoryMetrics();
    let activeGlobal = 0;
    let peakGlobal = 0;
    const activeByHost = new Map<string, number>();
    const peakByHost = new Map<string, number>();

    const http: WebhookFetch = async (url) => {
      const host = new URL(url).hostname;
      activeGlobal += 1;
      peakGlobal = Math.max(peakGlobal, activeGlobal);
      const nextHost = (activeByHost.get(host) ?? 0) + 1;
      activeByHost.set(host, nextHost);
      peakByHost.set(host, Math.max(peakByHost.get(host) ?? 0, nextHost));

      await new Promise((resolve) => setTimeout(resolve, 15));

      activeGlobal -= 1;
      activeByHost.set(host, (activeByHost.get(host) ?? 1) - 1);
      return okResponse();
    };

    const dispatcher = new WebhookDispatcher({
      endpoints: [
        makeEndpoint("ep1"),
        makeEndpoint("ep2"),
        makeEndpoint("ep3"),
      ],
      store,
      http,
      metrics,
      now: () => BASE_NOW,
      concurrency: 3,
      perEndpointConcurrency: 1,
    });

    await dispatcher.enqueue(makeEvent("evt_1"));
    await dispatcher.enqueue(makeEvent("evt_2"));

    const result = await dispatcher.dispatchDue(BASE_NOW);
    expect(result.deliveries).toHaveLength(6);
    expect(peakGlobal).toBeLessThanOrEqual(3);
    expect(peakGlobal).toBeGreaterThan(1);
    for (const peak of peakByHost.values()) {
      expect(peak).toBe(1);
    }

    const samples = metrics.snapshot();
    expect(samples.some((s) => s.name === "parabola_webhook_in_flight")).toBe(
      true,
    );
    expect(
      samples.filter((s) => s.name === "parabola_webhook_queue_depth"),
    ).toHaveLength(3);
  });

  it("prevents a slow endpoint from delaying a healthy endpoint", async () => {
    const store = new MemoryWebhookDeliveryStore();
    const slowGate = deferred<WebhookHttpResponse>();
    const completed: string[] = [];

    const http: WebhookFetch = async (url) => {
      if (url.includes("slow.example.com")) {
        const res = await slowGate.promise;
        completed.push("slow");
        return res;
      }
      completed.push("fast");
      return okResponse();
    };

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint("slow"), makeEndpoint("fast")],
      store,
      http,
      now: () => BASE_NOW,
      concurrency: 2,
      perEndpointConcurrency: 1,
    });

    await dispatcher.enqueue(makeEvent("evt_mixed"));
    const dispatchPromise = dispatcher.dispatchDue(BASE_NOW);

    // Wait briefly so the fast endpoint finishes while slow is still blocked.
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(completed).toEqual(["fast"]);

    slowGate.resolve(okResponse());
    const result = await dispatchPromise;
    expect(result.deliveries).toHaveLength(2);
    expect(completed).toEqual(["fast", "slow"]);
  });

  it("enforces per-endpoint rate limits using fake clocks and emits throttled metrics", async () => {
    let clock = BASE_NOW;
    const store = new MemoryWebhookDeliveryStore();
    const metrics = new MemoryMetrics();
    const http: WebhookFetch = async () => okResponse();

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint("limited")],
      store,
      http,
      metrics,
      now: () => clock,
      concurrency: 2,
      perEndpointRateLimit: { maxDeliveries: 2, windowMs: 1_000 },
    });

    await dispatcher.enqueue(makeEvent("e1", clock));
    await dispatcher.enqueue(makeEvent("e2", clock));
    await dispatcher.enqueue(makeEvent("e3", clock));

    const pass1 = await dispatcher.dispatchDue(clock);
    expect(pass1.deliveries).toHaveLength(2);

    const throttled = metrics
      .snapshot()
      .filter((s) => s.name === "parabola_webhook_throttled_total");
    expect(throttled).toHaveLength(1);
    expect(throttled[0]?.labels).toEqual({
      endpoint_id: "limited",
      reason: "rate_limit",
    });

    // Advance past rate limit window so the 3rd delivery proceeds.
    clock += 1_001;
    const pass2 = await dispatcher.dispatchDue(clock);
    expect(pass2.deliveries).toHaveLength(1);
    expect(pass2.deliveries[0]?.status).toBe("delivered");
  });

  it("applies adaptive backoff after consecutive failures and resets on success", async () => {
    let clock = BASE_NOW;
    const store = new MemoryWebhookDeliveryStore();
    const metrics = new MemoryMetrics();
    const responses = [okResponse(500), okResponse(500), okResponse(200)];
    const http: WebhookFetch = async () => responses.shift() ?? okResponse(200);

    const dispatcher = new WebhookDispatcher({
      endpoints: [makeEndpoint("flaky")],
      store,
      http,
      metrics,
      now: () => clock,
      maxAttempts: 1,
      adaptiveBackoff: {
        failureThreshold: 2,
        baseDelayMs: 5_000,
        maxDelayMs: 20_000,
      },
    });

    await dispatcher.enqueue(makeEvent("f1", clock));
    await dispatcher.enqueue(makeEvent("f2", clock));
    await dispatcher.enqueue(makeEvent("f3", clock));

    // f1 and f2 fail -> threshold (2) reached -> f3 throttled by adaptive_backoff.
    const pass1 = await dispatcher.dispatchDue(clock);
    expect(pass1.deliveries).toHaveLength(2);

    const throttled = metrics
      .snapshot()
      .filter((s) => s.name === "parabola_webhook_throttled_total");
    expect(throttled.some((s) => s.labels?.reason === "adaptive_backoff")).toBe(
      true,
    );

    // Still inside cooldown at +2000ms -> nothing dispatched.
    clock += 2_000;
    const pass2 = await dispatcher.dispatchDue(clock);
    expect(pass2.deliveries).toHaveLength(0);

    // Past 5000ms cooldown -> f3 succeeds and resets adaptive state.
    clock += 4_000;
    const pass3 = await dispatcher.dispatchDue(clock);
    expect(pass3.deliveries).toHaveLength(1);
    expect(pass3.deliveries[0]?.status).toBe("delivered");

    // A subsequent delivery after recovery is NOT throttled.
    await dispatcher.enqueue(makeEvent("f4", clock));
    const pass4 = await dispatcher.dispatchDue(clock);
    expect(pass4.deliveries).toHaveLength(1);
    expect(pass4.deliveries[0]?.status).toBe("delivered");
  });

  it("rejects invalid concurrency, rate-limit, and adaptive backoff options", () => {
    const store = new MemoryWebhookDeliveryStore();
    const base = { endpoints: [makeEndpoint("ep")], store };

    expect(() => new WebhookDispatcher({ ...base, concurrency: 0 })).toThrow(
      RangeError,
    );
    expect(
      () => new WebhookDispatcher({ ...base, perEndpointConcurrency: -1 }),
    ).toThrow(RangeError);
    expect(
      () =>
        new WebhookDispatcher({
          ...base,
          perEndpointRateLimit: { maxDeliveries: 0, windowMs: 1_000 },
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new WebhookDispatcher({
          ...base,
          adaptiveBackoff: { failureThreshold: 0 },
        }),
    ).toThrow(RangeError);
  });
});
