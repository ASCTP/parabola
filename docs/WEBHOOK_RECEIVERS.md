# Webhook Receiver Kit

`@asctp/parabola/webhooks` provides zero-dependency receiver helpers for **Fetch API**, **Express**, **Fastify**, and **Hono**.

## Raw Body Requirement

HMAC-SHA256 verification signs the exact raw UTF-8 request body. Parsing JSON before verifying breaks signature verification.

### Fetch API (Cloudflare Workers, Next.js App Router, Deno, Bun)

```ts
import { createFetchWebhookHandler, WebhookReplayGuard } from "@asctp/parabola/webhooks";

const replayGuard = new WebhookReplayGuard();

export const POST = createFetchWebhookHandler({
  secret: [process.env.WEBHOOK_SECRET!, process.env.WEBHOOK_PREVIOUS_SECRET!],
  replayGuard,
  onEvent: async (event) => {
    console.log("Verified event:", event.id, event.type);
  },
});
```

### Express

Mount `express.raw({ type: "application/json" })` on the webhook route before the handler:

```ts
import express from "express";
import { createExpressWebhookHandler } from "@asctp/parabola/webhooks";

const app = express();
app.post(
  "/webhooks/parabola",
  express.raw({ type: "application/json" }),
  createExpressWebhookHandler({
    secret: process.env.WEBHOOK_SECRET!,
    onEvent: async (event) => {
      console.log("Verified event:", event.id, event.type);
    },
  }),
);
```

### Fastify

Preserve `request.rawBody` (e.g. via `fastify-raw-body` or a custom `application/json` content-type parser):

```ts
import { createFastifyWebhookHandler } from "@asctp/parabola/webhooks";

fastify.post(
  "/webhooks/parabola",
  createFastifyWebhookHandler({
    secret: process.env.WEBHOOK_SECRET!,
    onEvent: async (event) => {
      console.log("Verified event:", event.id, event.type);
    },
  }),
);
```

### Hono

```ts
import { Hono } from "hono";
import { createHonoWebhookHandler } from "@asctp/parabola/webhooks";

const app = new Hono();
app.post(
  "/webhooks/parabola",
  createHonoWebhookHandler({
    secret: process.env.WEBHOOK_SECRET!,
    onEvent: async (event) => {
      console.log("Verified event:", event.id, event.type);
    },
  }),
);
```
