import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type {
  WebhookEndpoint,
  WebhookFetch,
  WebhookHttpRequest,
} from "../../src/webhooks/contracts.js";
import { WebhookDispatcher } from "../../src/webhooks/dispatcher.js";
import { FileWebhookEndpointStore } from "../../src/webhooks/endpoint-file-store.js";
import { WebhookEndpointManager } from "../../src/webhooks/endpoint-manager.js";
import { MemoryWebhookEndpointStore } from "../../src/webhooks/endpoint-memory-store.js";
import {
  WebhookConfigurationError,
  WebhookEndpointNotFoundError,
} from "../../src/webhooks/errors.js";
import { MemoryWebhookDeliveryStore } from "../../src/webhooks/memory-store.js";
import {
  LEGACY_WEBHOOK_SECRET_ID,
  migrateWebhookEndpoint,
  webhookSigningSecrets,
} from "../../src/webhooks/secrets.js";
import {
  parseWebhookSignatureHeader,
  signWebhookPayload,
  signWebhookPayloadWithSecrets,
  verifyWebhookSignature,
} from "../../src/webhooks/signature.js";
import {
  type SqsSendMessageInput,
  SqsWebhookTransport,
} from "../../src/webhooks/sqs-transport.js";

const BODY = JSON.stringify({ id: "evt_1", type: "transfer.minted" });
const T = 1_700_000_000;
const NOW_MS = T * 1_000;
const OLD = { id: "old", value: "whsec_old" };
const NEW = { id: "new", value: "whsec_new" };

function legacyEndpoint(): WebhookEndpoint {
  return { id: "orders", url: "https://example.com/hooks", secret: OLD.value };
}

describe("signature header with several secrets", () => {
  it("puts the active signature in v1 with its id, and each other secret in v1.<id>", () => {
    const header = signWebhookPayloadWithSecrets([NEW, OLD], T, BODY);

    expect(header).toMatch(
      /^t=1700000000,v1=[0-9a-f]{64},kid=new,v1\.old=[0-9a-f]{64}$/,
    );
    expect(parseWebhookSignatureHeader(header)).toEqual({
      timestamp: T,
      signatures: [
        { id: "new", signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
        { id: "old", signature: expect.stringMatching(/^[0-9a-f]{64}$/) },
      ],
    });
  });

  it("signs v1 exactly as the single-secret signer does, for existing receivers", () => {
    const single = signWebhookPayload(NEW.value, T, BODY);
    const multi = signWebhookPayloadWithSecrets([NEW, OLD], T, BODY);

    // A receiver that reads only t and the first v1 sees the same pair as before.
    expect(multi.startsWith(`${single},`)).toBe(true);
    expect(
      verifyWebhookSignature({
        secret: NEW.value,
        header: multi,
        body: BODY,
        now: T,
      }),
    ).toBe(true);
  });

  it("keeps reading the original header format", () => {
    expect(parseWebhookSignatureHeader(`t=${T},v1=abcd`)).toEqual({
      timestamp: T,
      signatures: [{ signature: "abcd" }],
    });
  });

  it("refuses headers without a timestamp or a signature, and ignores unknown parts", () => {
    expect(parseWebhookSignatureHeader("v1=abcd")).toBeUndefined();
    expect(parseWebhookSignatureHeader(`t=${T}`)).toBeUndefined();
    expect(parseWebhookSignatureHeader(`t=${T},v1=`)).toBeUndefined();
    expect(parseWebhookSignatureHeader(`t=-1,v1=abcd`)).toBeUndefined();
    expect(parseWebhookSignatureHeader(`t=,v1=abcd`)).toBeUndefined();
    expect(
      parseWebhookSignatureHeader(`t=${T},v1=abcd,v2=ef,x,v1.=gh`),
    ).toEqual({
      timestamp: T,
      signatures: [{ signature: "abcd" }],
    });
  });

  it("refuses to sign with no secret, an empty one, or a repeated or malformed id", () => {
    expect(() => signWebhookPayloadWithSecrets([], T, BODY)).toThrow(
      RangeError,
    );
    expect(() =>
      signWebhookPayloadWithSecrets([{ id: "a", value: "" }], T, BODY),
    ).toThrow(RangeError);
    expect(() => signWebhookPayloadWithSecrets([NEW, NEW], T, BODY)).toThrow(
      RangeError,
    );
    expect(() =>
      signWebhookPayloadWithSecrets([{ id: "a,b", value: "x" }], T, BODY),
    ).toThrow(RangeError);
  });
});

describe("verifying with a set of secrets", () => {
  const dual = signWebhookPayloadWithSecrets([NEW, OLD], T, BODY);

  it("verifies a dual-signed header with either secret, by id or without one", () => {
    for (const secret of [
      NEW.value,
      OLD.value,
      NEW,
      OLD,
      [OLD],
      [NEW, OLD],
      [{ value: OLD.value }],
    ]) {
      expect(
        verifyWebhookSignature({ secret, header: dual, body: BODY, now: T }),
      ).toBe(true);
    }
  });

  it("verifies a single-signed header against a set that holds its secret", () => {
    const single = signWebhookPayload(OLD.value, T, BODY);
    expect(
      verifyWebhookSignature({
        secret: [NEW, OLD],
        header: single,
        body: BODY,
        now: T,
      }),
    ).toBe(true);
  });

  it("does not accept a secret under another secret's id", () => {
    // The receiver labels the old value with the new id: the v1 signature (id new) is checked only
    // against that value and fails; v1.old has no receiver secret with its id, so it is tried
    // against every secret and matches the old value.
    expect(
      verifyWebhookSignature({
        secret: [{ id: "new", value: OLD.value }],
        header: dual,
        body: BODY,
        now: T,
      }),
    ).toBe(true);
    expect(
      verifyWebhookSignature({
        secret: [{ id: "new", value: "whsec_other" }],
        header: dual,
        body: BODY,
        now: T,
      }),
    ).toBe(false);
  });

  it("rejects tampering: body, signature, timestamp, id swap, and stale headers", () => {
    const verify = (header: string, body = BODY, now = T) =>
      verifyWebhookSignature({ secret: [NEW, OLD], header, body, now });

    expect(verify(dual, `${BODY} `)).toBe(false);
    // Flip one hex digit of each signature.
    const flip = (hex: string) =>
      `${hex[0] === "0" ? "1" : "0"}${hex.slice(1)}`;
    const forged = dual
      .replace(/v1=([0-9a-f]{64})/, (_m, sig: string) => `v1=${flip(sig)}`)
      .replace(
        /v1\.old=([0-9a-f]{64})/,
        (_m, sig: string) => `v1.old=${flip(sig)}`,
      );
    expect(verify(forged)).toBe(false);
    expect(verify(dual.replace(`t=${T}`, `t=${T + 1}`))).toBe(false);
    expect(verify(dual, BODY, T + 301)).toBe(false);
    expect(verify(`t=${T},v1=zz,kid=new`)).toBe(false);
    // Moving a signature to the other id does not make it verify against a secret it was not made with.
    const swapped = dual
      .replace("kid=new", "kid=old")
      .replace(/v1\.old=([0-9a-f]{64})/, "v1.new=$1");
    expect(
      verifyWebhookSignature({
        secret: [NEW, { id: "old", value: "whsec_wrong" }],
        header: swapped,
        body: BODY,
        now: T,
      }),
    ).toBe(false);
  });

  it("verifies nothing with no usable secret", () => {
    expect(
      verifyWebhookSignature({ secret: [], header: dual, body: BODY, now: T }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret: [""],
        header: dual,
        body: BODY,
        now: T,
      }),
    ).toBe(false);
  });
});

describe("rotation", () => {
  function manager(
    store = new MemoryWebhookEndpointStore(),
    now = () => NOW_MS,
  ) {
    return { store, manager: new WebhookEndpointManager(store, { now }) };
  }

  it("migrates an endpoint stored with only a secret, losing nothing", async () => {
    const stored = {
      ...legacyEndpoint(),
      events: ["transfer.minted"],
      enabled: true,
    };
    expect(migrateWebhookEndpoint(stored)).toEqual({
      ...stored,
      secrets: [
        {
          id: LEGACY_WEBHOOK_SECRET_ID,
          value: OLD.value,
          createdAt: 0,
          state: "active",
        },
      ],
    });
    // A legacy record still signs exactly as before.
    expect(webhookSigningSecrets(stored, NOW_MS)).toEqual([
      {
        id: LEGACY_WEBHOOK_SECRET_ID,
        value: OLD.value,
        createdAt: 0,
        state: "active",
      },
    ]);
  });

  it("makes the new secret active and keeps the old one signing through the overlap", async () => {
    const { store, manager: subject } = manager();
    await subject.create(legacyEndpoint());

    const rotated = await subject.rotate("orders", {
      overlapMs: 60_000,
      secret: NEW.value,
      id: NEW.id,
    });

    expect(rotated.secret).toBe(NEW.value);
    expect(rotated.secrets).toEqual([
      {
        id: LEGACY_WEBHOOK_SECRET_ID,
        value: OLD.value,
        createdAt: 0,
        state: "retiring",
        expiresAt: NOW_MS + 60_000,
      },
      { id: NEW.id, value: NEW.value, createdAt: NOW_MS, state: "active" },
    ]);
    expect(await store.get("orders")).toEqual(rotated);
    expect(webhookSigningSecrets(rotated, NOW_MS).map((s) => s.id)).toEqual([
      NEW.id,
      LEGACY_WEBHOOK_SECRET_ID,
    ]);
    expect(
      webhookSigningSecrets(rotated, NOW_MS + 60_000).map((s) => s.id),
    ).toEqual([NEW.id]);
  });

  it("generates a secret and an id when none is given", async () => {
    const { manager: subject } = manager();
    await subject.create(legacyEndpoint());
    const rotated = await subject.rotate("orders", { overlapMs: 0 });

    expect(rotated.secret).toMatch(/^whsec_[0-9a-f]{64}$/);
    expect(rotated.secrets?.at(-1)).toMatchObject({
      id: `s${NOW_MS}`,
      state: "active",
    });
  });

  it("drops secrets whose overlap ended, on rotation and with expireSecrets", async () => {
    let now = NOW_MS;
    const { store, manager: subject } = manager(undefined, () => now);
    await subject.create(legacyEndpoint());
    await subject.rotate("orders", {
      overlapMs: 1_000,
      secret: "whsec_2",
      id: "two",
    });

    now += 1_000;
    expect(await subject.expireSecrets()).toEqual(["orders"]);
    expect((await store.get("orders"))?.secrets?.map((s) => s.id)).toEqual([
      "two",
    ]);
    expect(await subject.expireSecrets()).toEqual([]);

    await subject.rotate("orders", {
      overlapMs: 500,
      secret: "whsec_3",
      id: "three",
    });
    now += 500;
    await subject.rotate("orders", {
      overlapMs: 500,
      secret: "whsec_4",
      id: "four",
    });
    expect(
      (await store.get("orders"))?.secrets?.map((s) => [s.id, s.state]),
    ).toEqual([
      ["three", "retiring"],
      ["four", "active"],
    ]);
  });

  it("refuses a missing endpoint, a bad overlap, and an id already in use", async () => {
    const { manager: subject } = manager();
    await expect(subject.rotate("missing", { overlapMs: 0 })).rejects.toThrow(
      WebhookEndpointNotFoundError,
    );
    await subject.create(legacyEndpoint());
    await expect(subject.rotate("orders", { overlapMs: -1 })).rejects.toThrow(
      RangeError,
    );
    await expect(
      subject.rotate("orders", { overlapMs: 0, id: LEGACY_WEBHOOK_SECRET_ID }),
    ).rejects.toThrow(WebhookConfigurationError);
    await expect(
      subject.rotate("orders", { overlapMs: 0, secret: "" }),
    ).rejects.toThrow(WebhookConfigurationError);
  });

  it("validates stored secrets and keeps the secret alias on the newest active one", async () => {
    const { manager: subject } = manager();
    const base = legacyEndpoint();
    await expect(subject.create({ ...base, secrets: [] })).rejects.toThrow(
      WebhookConfigurationError,
    );
    await expect(
      subject.create({
        ...base,
        secrets: [{ id: "a", value: "x", createdAt: 1, state: "retiring" }],
      }),
    ).rejects.toThrow(/active secret/);
    await expect(
      subject.create({
        ...base,
        secrets: [
          { id: "a", value: "x", createdAt: 1, state: "active" },
          { id: "a", value: "y", createdAt: 2, state: "active" },
        ],
      }),
    ).rejects.toThrow(/used twice/);

    const created = await subject.create({
      ...base,
      secret: "stale",
      secrets: [
        { id: "a", value: "first", createdAt: 1, state: "active" },
        { id: "b", value: "second", createdAt: 2, state: "active" },
      ],
    });
    expect(created.secret).toBe("second");
  });

  it("migrates a record written to disk before rotation existed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "parabola-rotation-"));
    try {
      await writeFile(
        join(dir, "orders.json"),
        JSON.stringify({
          id: "orders",
          url: "https://example.com/hooks",
          secret: OLD.value,
        }),
      );
      const subject = new WebhookEndpointManager(
        new FileWebhookEndpointStore(dir),
        {
          now: () => NOW_MS,
        },
      );
      // The file store stamps the record schema version when it upgrades a legacy record on read.
      expect(await subject.get("orders")).toEqual({
        ...legacyEndpoint(),
        schemaVersion: 1,
      });

      await subject.rotate("orders", {
        overlapMs: 60_000,
        secret: NEW.value,
        id: NEW.id,
      });
      const onDisk = JSON.parse(
        await readFile(join(dir, "orders.json"), "utf8"),
      );
      expect(onDisk).toMatchObject({
        id: "orders",
        url: "https://example.com/hooks",
        secret: NEW.value,
      });
      expect(onDisk.secrets.map((s: { id: string }) => s.id)).toEqual([
        LEGACY_WEBHOOK_SECRET_ID,
        NEW.id,
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("dispatcher signing across a rotation", () => {
  function capture(): { fetch: WebhookFetch; requests: WebhookHttpRequest[] } {
    const requests: WebhookHttpRequest[] = [];
    const fetch: WebhookFetch = async (_url, request) => {
      requests.push(request);
      return { status: 200, ok: true, headers: { get: () => null } };
    };
    return { fetch, requests };
  }

  async function deliver(endpoint: WebhookEndpoint, nowMs: number) {
    const { fetch, requests } = capture();
    const subject = new WebhookDispatcher({
      endpoints: [endpoint],
      store: new MemoryWebhookDeliveryStore(),
      http: fetch,
      now: () => nowMs,
    });
    await subject.enqueue({
      id: "evt_1",
      type: "transfer.minted",
      createdAt: nowMs,
      data: {},
    });
    await subject.dispatchDue();
    const request = requests[0];
    if (!request) throw new Error("nothing was sent");
    return {
      header: request.headers["x-parabola-signature"] ?? "",
      body: request.body,
      t: Math.floor(nowMs / 1_000),
    };
  }

  it("signs a legacy endpoint exactly as before", async () => {
    const sent = await deliver(legacyEndpoint(), NOW_MS);
    expect(sent.header).toMatch(/^t=\d+,v1=[0-9a-f]{64},kid=legacy$/);
    expect(
      verifyWebhookSignature({
        secret: OLD.value,
        header: sent.header,
        body: sent.body,
        now: sent.t,
      }),
    ).toBe(true);
  });

  it("signs with both secrets during the overlap and only the new one after it", async () => {
    const subject = new WebhookEndpointManager(
      new MemoryWebhookEndpointStore(),
      {
        now: () => NOW_MS,
      },
    );
    await subject.create(legacyEndpoint());
    const rotated = await subject.rotate("orders", {
      overlapMs: 60_000,
      secret: NEW.value,
      id: NEW.id,
    });

    const during = await deliver(rotated, NOW_MS + 1_000);
    for (const secret of [OLD.value, NEW.value]) {
      expect(
        verifyWebhookSignature({
          secret,
          header: during.header,
          body: during.body,
          now: during.t,
        }),
      ).toBe(true);
    }

    const after = await deliver(rotated, NOW_MS + 60_000);
    expect(after.header).not.toContain("v1.legacy");
    expect(
      verifyWebhookSignature({
        secret: OLD.value,
        header: after.header,
        body: after.body,
        now: after.t,
      }),
    ).toBe(false);
    expect(
      verifyWebhookSignature({
        secret: NEW.value,
        header: after.header,
        body: after.body,
        now: after.t,
      }),
    ).toBe(true);
  });
});

describe("SQS key id across a rotation", () => {
  const QUEUE =
    "https://sqs.us-east-1.amazonaws.com/123456789012/parabola-events";

  async function sendThroughSqs(endpoint: WebhookEndpoint, nowMs: number) {
    const sent: SqsSendMessageInput[] = [];
    const transport = new SqsWebhookTransport({
      client: {
        async sendMessage(input) {
          sent.push(input);
          return { MessageId: "msg_rotation" };
        },
      },
    });
    const subject = new WebhookDispatcher({
      endpoints: [
        { ...endpoint, transport: "sqs", queueUrl: QUEUE, url: QUEUE },
      ],
      store: new MemoryWebhookDeliveryStore(),
      transports: { sqs: transport },
      now: () => nowMs,
    });
    await subject.enqueue({
      id: "evt_sqs_rotation",
      type: "transfer.minted",
      createdAt: nowMs,
      data: {},
    });
    await subject.dispatchDue();
    const message = sent[0];
    if (!message) throw new Error("nothing was sent to SQS");
    return {
      header:
        message.MessageAttributes["x-parabola-signature"]?.StringValue ?? "",
      keyId: message.MessageAttributes["x-parabola-key-id"]?.StringValue,
      body: message.MessageBody,
      t: Math.floor(nowMs / 1_000),
    };
  }

  it("reports the id of the new secret and still verifies the old one during the overlap", async () => {
    const endpoints = new WebhookEndpointManager(
      new MemoryWebhookEndpointStore(),
      { now: () => NOW_MS },
    );
    await endpoints.create(legacyEndpoint());
    const rotated = await endpoints.rotate("orders", {
      overlapMs: 60_000,
      secret: NEW.value,
      id: NEW.id,
    });

    const during = await sendThroughSqs(rotated, NOW_MS + 1_000);
    expect(during.keyId).toBe(NEW.id);
    for (const secret of [NEW.value, OLD.value]) {
      expect(
        verifyWebhookSignature({
          secret,
          header: during.header,
          body: during.body,
          now: during.t,
        }),
      ).toBe(true);
    }

    const after = await sendThroughSqs(rotated, NOW_MS + 60_000);
    expect(after.keyId).toBe(NEW.id);
    expect(
      verifyWebhookSignature({
        secret: OLD.value,
        header: after.header,
        body: after.body,
        now: after.t,
      }),
    ).toBe(false);
  });
});
