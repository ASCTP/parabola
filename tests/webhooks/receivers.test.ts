import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_DELIVERY_ID_HEADER,
  DEFAULT_SIGNATURE_HEADER,
  WebhookReplayGuard,
  createExpressWebhookHandler,
  createFastifyWebhookHandler,
  createFetchWebhookHandler,
  createHonoWebhookHandler,
  signWebhookPayload,
} from "../../src/webhooks/index.js";

const SECRET = "whsec_primary_secret";
const OLD_SECRET = "whsec_rotated_secret";
const TIMESTAMP = 1_700_000_000;
const EVENT_BODY = JSON.stringify({
  id: "evt_1",
  type: "transfer.minted",
  createdAt: TIMESTAMP * 1000,
  data: { idempotencyKey: "k1" },
});

describe("Webhook receiver kit", () => {
  it("Fetch handler verifies valid signatures, supports secret rotation, and rejects tampering/stale/replay", async () => {
    const onEvent = vi.fn();
    const replayGuard = new WebhookReplayGuard({ ttlMs: 60_000 });
    const handler = createFetchWebhookHandler({
      secret: [SECRET, OLD_SECRET],
      onEvent,
      replayGuard,
      now: () => TIMESTAMP,
    });

    // Valid signature with rotated (second) secret
    const sig = signWebhookPayload(OLD_SECRET, TIMESTAMP, EVENT_BODY);
    const res = await handler(
      new Request("https://example.com/webhooks", {
        method: "POST",
        headers: {
          [DEFAULT_SIGNATURE_HEADER]: sig,
          [DEFAULT_DELIVERY_ID_HEADER]: "del_1",
        },
        body: EVENT_BODY,
      }),
    );
    expect(res.status).toBe(200);
    expect(onEvent).toHaveBeenCalledTimes(1);

    // Replay returns 409 by default
    const replayRes = await handler(
      new Request("https://example.com/webhooks", {
        method: "POST",
        headers: {
          [DEFAULT_SIGNATURE_HEADER]: sig,
          [DEFAULT_DELIVERY_ID_HEADER]: "del_1",
        },
        body: EVENT_BODY,
      }),
    );
    expect(replayRes.status).toBe(409);
    expect(onEvent).toHaveBeenCalledTimes(1);

    // Tampered payload returns 401
    const tamperedRes = await handler(
      new Request("https://example.com/webhooks", {
        method: "POST",
        headers: { [DEFAULT_SIGNATURE_HEADER]: sig },
        body: `${EVENT_BODY} `,
      }),
    );
    expect(tamperedRes.status).toBe(401);

    // Stale timestamp returns 401
    const staleSig = signWebhookPayload(SECRET, TIMESTAMP - 600, EVENT_BODY);
    const staleRes = await handler(
      new Request("https://example.com/webhooks", {
        method: "POST",
        headers: { [DEFAULT_SIGNATURE_HEADER]: staleSig },
        body: EVENT_BODY,
      }),
    );
    expect(staleRes.status).toBe(401);
  });

  it("Express handler verifies Buffer raw body and returns 400 if body was pre-parsed", async () => {
    const onEvent = vi.fn();
    const handler = createExpressWebhookHandler({
      secret: SECRET,
      onEvent,
      now: () => TIMESTAMP,
    });

    const sig = signWebhookPayload(SECRET, TIMESTAMP, EVENT_BODY);
    let status = 0;
    let payload: unknown;
    const res = {
      status(code: number) {
        status = code;
        return this;
      },
      json(body: unknown) {
        payload = body;
        return this;
      },
    };

    await handler(
      {
        headers: { [DEFAULT_SIGNATURE_HEADER]: sig },
        body: Buffer.from(EVENT_BODY, "utf8"),
      },
      res,
    );
    expect(status).toBe(200);
    expect(payload).toEqual({ ok: true });
    expect(onEvent).toHaveBeenCalledTimes(1);

    // Pre-parsed object body without rawBody must return 400
    await handler(
      {
        headers: { [DEFAULT_SIGNATURE_HEADER]: sig },
        body: { id: "evt_1" },
      },
      res,
    );
    expect(status).toBe(400);
  });

  it("Fastify handler verifies rawBody and returns 500 when application handler throws", async () => {
    const handler = createFastifyWebhookHandler({
      secret: SECRET,
      onEvent: () => {
        throw new Error("database down");
      },
      now: () => TIMESTAMP,
    });

    const sig = signWebhookPayload(SECRET, TIMESTAMP, EVENT_BODY);
    let status = 0;
    let payload: unknown;
    const reply = {
      code(code: number) {
        status = code;
        return this;
      },
      send(body: unknown) {
        payload = body;
        return this;
      },
    };

    await handler(
      {
        headers: { [DEFAULT_SIGNATURE_HEADER]: sig },
        rawBody: EVENT_BODY,
      },
      reply,
    );
    expect(status).toBe(500);
    expect(payload).toEqual({ error: "Webhook handler failed" });
  });

  it("Hono handler verifies raw text body and supports configurable duplicateStatus: 200", async () => {
    const onEvent = vi.fn();
    const replayGuard = new WebhookReplayGuard({ ttlMs: 60_000 });
    const handler = createHonoWebhookHandler({
      secret: SECRET,
      onEvent,
      replayGuard,
      duplicateStatus: 200,
      now: () => TIMESTAMP,
    });

    const sig = signWebhookPayload(SECRET, TIMESTAMP, EVENT_BODY);
    const makeCtx = () => ({
      req: {
        text: async () => EVENT_BODY,
        header: (name: string) =>
          name.toLowerCase() === DEFAULT_SIGNATURE_HEADER ? sig : undefined,
      },
      json: (data: unknown, status = 200) =>
        new Response(JSON.stringify(data), { status }),
    });

    const first = await handler(makeCtx());
    expect(first.status).toBe(200);
    const dup = await handler(makeCtx());
    expect(dup.status).toBe(200);
    expect(onEvent).toHaveBeenCalledTimes(1);
  });
});
