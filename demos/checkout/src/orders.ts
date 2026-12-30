import {
  type TransferWebhookEvent,
  verifyWebhookSignature,
} from "@asctp/parabola/webhooks";

/** An order is marked paid only from a verified `transfer.minted` webhook, never from the client. */
export interface Order {
  reference: string;
  /** USDC, up to 6 decimals. */
  amount: string;
  recipient: string;
  /** Epoch ms. */
  expiresAt: number;
  status: "open" | "paid" | "underpaid" | "overpaid" | "paid_late";
  received?: string;
}

export function toUnits(amount: string): bigint {
  const match = /^(\d+)(?:\.(\d{1,6}))?$/.exec(amount);
  if (!match) throw new RangeError(`Invalid USDC amount: "${amount}"`);
  return BigInt(match[1] ?? "0") * 1_000_000n + BigInt((match[2] ?? "").padEnd(6, "0"));
}

export type WebhookOutcome = "invalid_signature" | "ignored" | "duplicate" | "applied";

export function createOrderBook(secret: string) {
  const orders = new Map<string, Order>();
  const seen = new Set<string>();

  return {
    add(order: Omit<Order, "status">): void {
      toUnits(order.amount);
      orders.set(order.reference, { ...order, status: "open" });
    },
    get: (reference: string) => orders.get(reference),
    handleWebhook(body: string, header: string | undefined, now?: number): WebhookOutcome {
      if (!header || !verifyWebhookSignature({ secret, body, header, now })) {
        return "invalid_signature";
      }
      const event = JSON.parse(body) as TransferWebhookEvent;
      if (seen.has(event.id)) return "duplicate";
      seen.add(event.id);

      const { data } = event;
      const reference = String(data.metadata?.reference ?? "");
      const order = orders.get(reference);
      if (event.type !== "transfer.minted" || order?.status !== "open") return "ignored";
      if (data.recipient !== order.recipient) return "ignored";

      const paid = toUnits(data.amount);
      const due = toUnits(order.amount);
      order.received = data.amount;
      order.status =
        paid < due
          ? "underpaid"
          : event.createdAt > order.expiresAt
            ? "paid_late"
            : paid > due
              ? "overpaid"
              : "paid";
      return "applied";
    },
  };
}
